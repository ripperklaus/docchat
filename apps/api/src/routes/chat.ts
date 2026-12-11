import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { withUser } from "../db/pool.js";
import { askQuestion, listMessages, NotFoundError } from "../rag/answer.js";

const uuid = z.string().uuid();

export function chatRouter(): Router {
  const r = Router();

  r.get("/", async (req, res) => {
    const rows = await withUser(req.userId!, async (db) =>
      (await db.query(`SELECT id, title, created_at FROM conversations ORDER BY created_at DESC LIMIT 200`)).rows,
    );
    res.json({ conversations: rows.map((c) => ({ id: c.id, title: c.title, createdAt: c.created_at })) });
  });

  r.post("/", async (req, res) => {
    const title = z.string().trim().min(1).max(200).catch("New conversation").parse(req.body?.title);
    const row = await withUser(req.userId!, async (db) =>
      (
        await db.query(`INSERT INTO conversations (user_id, title) VALUES ($1, $2) RETURNING id, title, created_at`, [
          req.userId,
          title,
        ])
      ).rows[0],
    );
    res.status(201).json({ conversation: { id: row.id, title: row.title, createdAt: row.created_at } });
  });

  r.delete("/:id", async (req, res) => {
    const id = uuid.safeParse(req.params.id);
    if (!id.success) return res.status(404).json({ error: "Conversation not found" });
    const result = await withUser(req.userId!, (db) => db.query(`DELETE FROM conversations WHERE id = $1`, [id.data]));
    if (result.rowCount === 0) return res.status(404).json({ error: "Conversation not found" });
    res.status(204).end();
  });

  r.get("/:id/messages", async (req, res) => {
    const id = uuid.safeParse(req.params.id);
    if (!id.success) return res.status(404).json({ error: "Conversation not found" });
    const found = await withUser(req.userId!, (db) => db.query(`SELECT 1 FROM conversations WHERE id = $1`, [id.data]));
    if (found.rowCount === 0) return res.status(404).json({ error: "Conversation not found" });
    res.json({ messages: await listMessages(req.userId!, id.data) });
  });

  const askLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: process.env.NODE_ENV === "test" ? 1000 : 20,
    keyGenerator: (req) => req.userId ?? "anon",
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many questions in a minute. Please wait a moment." },
  });

  const askBody = z.object({
    question: z.string().trim().min(1, "Ask a question").max(2000, "Question is too long (max 2000 characters)"),
    documentIds: z.array(uuid).max(200).nullish(),
  });

  r.post("/:id/messages", askLimiter, async (req, res) => {
    const id = uuid.safeParse(req.params.id);
    if (!id.success) return res.status(404).json({ error: "Conversation not found" });
    const body = askBody.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: body.error.issues[0].message });
    try {
      const message = await askQuestion(req.userId!, id.data, body.data.question, body.data.documentIds ?? null);
      res.json({ message });
    } catch (err) {
      if (err instanceof NotFoundError) return res.status(404).json({ error: err.message });
      throw err;
    }
  });

  return r;
}
