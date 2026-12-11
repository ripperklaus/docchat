import bcrypt from "bcryptjs";
import type { NextFunction, Request, Response } from "express";
import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { config } from "../config.js";
import { withSystem } from "../db/pool.js";

export const SESSION_COOKIE = "docchat_session";
const SESSION_DAYS = 7;
// Used to keep login timing the same whether or not the email exists.
const DUMMY_HASH = bcrypt.hashSync("not-a-real-password", 10);

declare module "express-serve-static-core" {
  interface Request {
    userId?: string;
  }
}

const credentials = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(8, "Password must be at least 8 characters").max(200),
});

function setSession(res: Response, userId: string) {
  const token = jwt.sign({ sub: userId }, config.jwtSecret, { expiresIn: `${SESSION_DAYS}d` });
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: config.cookieSecure,
    maxAge: SESSION_DAYS * 24 * 3600 * 1000,
    path: "/",
  });
}

export function clearSession(res: Response) {
  res.clearCookie(SESSION_COOKIE, { path: "/" });
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const token = req.cookies?.[SESSION_COOKIE];
  if (!token) return res.status(401).json({ error: "Not signed in" });
  try {
    const payload = jwt.verify(token, config.jwtSecret) as { sub: string };
    // The account may have been deleted since the token was issued.
    const exists = await withSystem((db) => db.query(`SELECT 1 FROM users WHERE id = $1`, [payload.sub]));
    if (exists.rowCount === 0) {
      clearSession(res);
      return res.status(401).json({ error: "Not signed in" });
    }
    req.userId = payload.sub;
    next();
  } catch {
    clearSession(res);
    return res.status(401).json({ error: "Session expired. Please sign in again." });
  }
}

export function authRouter(): Router {
  const r = Router();
  r.use(
    rateLimit({ windowMs: 15 * 60 * 1000, limit: process.env.NODE_ENV === "test" ? 1000 : 30, standardHeaders: true, legacyHeaders: false }),
  );

  r.post("/signup", async (req, res) => {
    const parsed = credentials.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0].message });
    const { email, password } = parsed.data;
    const hash = await bcrypt.hash(password, 12);
    try {
      const user = await withSystem(async (db) => {
        const { rows } = await db.query<{ id: string }>(
          `INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id`,
          [email, hash],
        );
        return rows[0];
      });
      setSession(res, user.id);
      res.status(201).json({ user: { id: user.id, email } });
    } catch (err) {
      if ((err as { code?: string }).code === "23505") {
        return res.status(409).json({ error: "An account with this email already exists." });
      }
      throw err;
    }
  });

  r.post("/login", async (req, res) => {
    const parsed = credentials.safeParse(req.body);
    if (!parsed.success) return res.status(401).json({ error: "Invalid email or password." });
    const { email, password } = parsed.data;
    const user = await withSystem(async (db) => {
      const { rows } = await db.query<{ id: string; password_hash: string }>(
        `SELECT id, password_hash FROM users WHERE lower(email) = $1`,
        [email],
      );
      return rows[0] ?? null;
    });
    const ok = await bcrypt.compare(password, user?.password_hash ?? DUMMY_HASH);
    if (!user || !ok) return res.status(401).json({ error: "Invalid email or password." });
    setSession(res, user.id);
    res.json({ user: { id: user.id, email } });
  });

  r.post("/logout", (_req, res) => {
    clearSession(res);
    res.json({ ok: true });
  });

  r.get("/me", requireAuth, async (req, res) => {
    const user = await withSystem(async (db) => {
      const { rows } = await db.query(`SELECT id, email, created_at FROM users WHERE id = $1`, [req.userId]);
      return rows[0];
    });
    res.json({ user: { id: user.id, email: user.email, createdAt: user.created_at } });
  });

  return r;
}
