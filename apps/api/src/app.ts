import bcrypt from "bcryptjs";
import cookieParser from "cookie-parser";
import express, { type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import multer from "multer";
import { authRouter, clearSession, requireAuth } from "./auth/auth.js";
import { config } from "./config.js";
import { withSystem } from "./db/pool.js";
import { chatRouter } from "./routes/chat.js";
import { documentsRouter } from "./routes/documents.js";

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use(helmet());
  app.use(express.json({ limit: "100kb" }));
  app.use(cookieParser());

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, aiProvider: config.ai.provider });
  });
  app.use("/api/auth", authRouter());
  app.use("/api/documents", requireAuth, documentsRouter());
  app.use("/api/conversations", requireAuth, chatRouter());

  // Deleting the account removes every row the user owns (FK cascades) in one transaction.
  app.delete("/api/account", requireAuth, async (req, res) => {
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    const ok = await withSystem(async (db) => {
      const { rows } = await db.query<{ password_hash: string }>(`SELECT password_hash FROM users WHERE id = $1`, [
        req.userId,
      ]);
      if (!rows[0] || !(await bcrypt.compare(password, rows[0].password_hash))) return false;
      await db.query(`DELETE FROM users WHERE id = $1`, [req.userId]);
      return true;
    });
    if (!ok) return res.status(403).json({ error: "Password is incorrect." });
    clearSession(res);
    res.status(204).end();
  });

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof multer.MulterError) {
      const tooBig = err.code === "LIMIT_FILE_SIZE";
      return res.status(tooBig ? 413 : 400).json({
        error: tooBig ? `File is too large (max ${config.upload.maxBytes / 1024 / 1024} MB).` : err.message,
      });
    }
    if ((err as { type?: string }).type === "entity.parse.failed") {
      return res.status(400).json({ error: "Invalid JSON" });
    }
    console.error("[api] unhandled error", err);
    res.status(500).json({ error: "Internal server error" });
  });

  return app;
}
