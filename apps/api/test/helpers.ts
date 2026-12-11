import request from "supertest";
import { createApp } from "../src/app.js";
import { migrate } from "../src/db/migrate.js";
import { getPool } from "../src/db/pool.js";
import { drainQueue } from "../src/ingest/worker.js";

export const app = createApp();

export async function resetDb() {
  const pool = getPool();
  await pool.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
  await migrate();
}

export async function signup(email: string, password = "correct horse battery") {
  const agent = request.agent(app);
  const res = await agent.post("/api/auth/signup").send({ email, password });
  if (res.status !== 201) throw new Error(`signup failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { agent, userId: res.body.user.id as string };
}

export async function uploadAndProcess(
  agent: ReturnType<typeof request.agent>,
  filename: string,
  content: string | Buffer,
  documentId?: string,
) {
  let req = agent.post("/api/documents").attach("file", Buffer.isBuffer(content) ? content : Buffer.from(content), filename);
  if (documentId) req = req.field("documentId", documentId);
  const res = await req;
  await drainQueue();
  return res;
}

export async function ask(agent: ReturnType<typeof request.agent>, question: string, documentIds?: string[]) {
  const convo = await agent.post("/api/conversations").send({ title: question.slice(0, 50) });
  const res = await agent
    .post(`/api/conversations/${convo.body.conversation.id}/messages`)
    .send({ question, documentIds });
  return { conversationId: convo.body.conversation.id as string, message: res.body.message, status: res.status };
}

export async function count(sql: string, params: unknown[] = []): Promise<number> {
  const { rows } = await getPool().query(sql, params);
  return Number(rows[0].n);
}
