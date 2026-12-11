import { ai } from "../ai/index.js";
import { config } from "../config.js";
import { withUser, type Db } from "../db/pool.js";
import { buildAnswerMessages, buildRepairMessages, buildRewriteMessages } from "./prompt.js";
import { isOverviewQuestion, leadingChunks, retrieve, type RetrievedChunk } from "./retrieve.js";
import { verifyAnswer } from "./verify.js";

export const NOT_FOUND_TEXT =
  "I couldn't find a reliable answer to that in your documents. Rather than guess, I'm not answering. The closest passages are below if you'd like to check them yourself.";
export const NO_DOCS_TEXT = "You don't have any processed documents to search yet. Upload a document and ask again.";

export class NotFoundError extends Error {}

export async function askQuestion(
  userId: string,
  conversationId: string,
  question: string,
  documentIds: string[] | null,
) {
  // 1. Save the question and load recent history (RLS: a foreign conversation simply isn't found).
  const history = await withUser(userId, async (db) => {
    const convo = await db.query(`SELECT id FROM conversations WHERE id = $1`, [conversationId]);
    if (convo.rowCount === 0) throw new NotFoundError("Conversation not found");
    const prev = await db.query<{ role: string; content: string }>(
      `SELECT role, content FROM messages
        WHERE conversation_id = $1 AND status IN ('ok') ORDER BY created_at DESC LIMIT 6`,
      [conversationId],
    );
    await db.query(`INSERT INTO messages (conversation_id, user_id, role, content) VALUES ($1, $2, 'user', $3)`, [
      conversationId,
      userId,
      question,
    ]);
    return prev.rows.reverse();
  });

  try {
    const hasDocs = await withUser(userId, async (db) => {
      const r = await db.query(`SELECT 1 FROM documents WHERE current_version_id IS NOT NULL LIMIT 1`);
      return (r.rowCount ?? 0) > 0;
    });
    if (!hasDocs) return saveAssistant(userId, conversationId, { kind: "no_docs" }, [], question);

    // 2. Resolve follow-ups ("what about the second one?") into a standalone query.
    const standalone =
      history.length > 0 ? (await ai().complete(buildRewriteMessages(history, question), { maxTokens: 200 })).trim() || question : question;

    // 3. Hybrid retrieval over current versions only.
    const [embedding] = await ai().embed([standalone]);
    const candidates = await withUser(userId, (db) => retrieve(db, userId, standalone, embedding, documentIds));
    let sources = candidates.slice(0, config.rag.contextChunks);

    // "What is this document about?" → read the beginning of the document(s) in order instead.
    const overview = isOverviewQuestion(standalone) || isOverviewQuestion(question);
    if (overview) {
      const docIds = documentIds?.length
        ? documentIds.slice(0, 3)
        : [...new Set(candidates.map((c) => c.documentId))].slice(0, 1);
      const lead = await withUser(userId, (db) => leadingChunks(db, userId, docIds, config.rag.contextChunks));
      if (lead.length) sources = lead;
    }

    // 4. Cheap gate: nothing remotely relevant → don't ask the model at all.
    const bestSim = Math.max(...sources.map((s) => s.similarity ?? 0), 0);
    const anyKeyword = sources.some((s) => s.keywordRank !== null);
    if (sources.length === 0 || (!overview && bestSim < config.rag.minSimilarity && !anyKeyword)) {
      return saveAssistant(userId, conversationId, { kind: "not_found", reason: "no_relevant_passages" }, sources, standalone);
    }

    // 5. Generate, then verify every quote against the source text.
    const messages = buildAnswerMessages(standalone, sources);
    const raw = await ai().complete(messages, { maxTokens: 900 });
    let verified = verifyAnswer(raw, sources);
    // Smaller models sometimes cite the wrong source or drift from the wording. Give them exactly one chance
    // to repair. The retry goes through the same check, so this can't let an unsupported claim through.
    if (verified.kind === "not_found" && verified.reason !== "model_declined") {
      if (config.debugModelOutput) console.log(`[debug] model output (${verified.reason}):\n${raw.slice(0, 3000)}`);
      const retryRaw = await ai().complete(buildRepairMessages(messages, raw), { maxTokens: 900 });
      const retried = verifyAnswer(retryRaw, sources);
      if (retried.kind === "answer") verified = retried;
      else if (config.debugModelOutput) console.log(`[debug] retry output (${retried.kind === "not_found" ? retried.reason : ""}):\n${retryRaw.slice(0, 3000)}`);
    }
    if (verified.kind === "not_found") {
      return saveAssistant(userId, conversationId, { kind: "not_found", reason: verified.reason }, sources, standalone);
    }
    return saveAssistant(
      userId,
      conversationId,
      {
        kind: "answer",
        text: verified.text,
        citations: verified.citations.map((c) => ({ n: c.n, chunk: sources[c.sourceIndex], quote: c.quote })),
        droppedSentences: verified.droppedSentences,
        gaps: null,
      },
      sources,
      standalone,
    );
  } catch (err) {
    console.error("[chat] answer failed", err);
    return saveAssistant(userId, conversationId, { kind: "error" }, [], question);
  }
}

type Outcome =
  | { kind: "answer"; text: string; citations: { n: number; chunk: RetrievedChunk; quote: string }[]; droppedSentences: number; gaps: string | null }
  | { kind: "not_found"; reason: string }
  | { kind: "no_docs" }
  | { kind: "error" };

async function saveAssistant(
  userId: string,
  conversationId: string,
  outcome: Outcome,
  sources: RetrievedChunk[],
  standalone: string,
) {
  const messageId = await withUser(userId, async (db) => {
    let status: "ok" | "not_found" | "error" = "ok";
    let content: string;
    const meta: Record<string, unknown> = { searchedFor: standalone };
    if (outcome.kind === "answer") {
      content = outcome.text;
      meta.droppedSentences = outcome.droppedSentences;
      if (outcome.gaps) meta.gaps = outcome.gaps;
    } else if (outcome.kind === "not_found") {
      status = "not_found";
      content = NOT_FOUND_TEXT;
      meta.reason = outcome.reason;
    } else if (outcome.kind === "no_docs") {
      status = "not_found";
      content = NO_DOCS_TEXT;
    } else {
      status = "error";
      content = "Something went wrong while answering. Please try again.";
    }

    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO messages (conversation_id, user_id, role, content, status, meta)
       VALUES ($1, $2, 'assistant', $3, $4, $5::jsonb) RETURNING id`,
      [conversationId, userId, content, status, JSON.stringify(meta)],
    );
    const id = rows[0].id;

    if (outcome.kind === "answer") {
      let inserted = 0;
      for (const c of outcome.citations) inserted += await insertCitation(db, id, userId, "cited", c.n, c.chunk, c.quote);
      // A document was deleted or replaced while we were answering: don't show an answer we can't source.
      if (inserted < outcome.citations.length) {
        await db.query(`DELETE FROM citations WHERE message_id = $1`, [id]);
        await db.query(`UPDATE messages SET status = 'not_found', content = $2, meta = meta || '{"reason":"source_changed"}' WHERE id = $1`, [
          id,
          "The document this answer came from changed while I was answering. Please ask again.",
        ]);
      }
    } else if (outcome.kind === "not_found") {
      let n = 1;
      for (const s of sources.slice(0, 3)) {
        n += await insertCitation(db, id, userId, "related", n, s, snippet(s.content));
      }
    }
    return id;
  });
  return getMessage(userId, messageId);
}

async function insertCitation(
  db: Db,
  messageId: string,
  userId: string,
  kind: "cited" | "related",
  n: number,
  chunk: RetrievedChunk,
  quote: string,
): Promise<number> {
  const [pageStart, pageEnd] = kind === "cited" ? pageOfQuote(chunk, quote) : [chunk.pageStart, chunk.pageEnd];
  // INSERT ... SELECT: if the chunk is gone (document deleted / superseded meanwhile), nothing is inserted.
  const r = await db.query(
    `INSERT INTO citations (message_id, user_id, kind, n, document_id, version_id, chunk_id, document_title, version_no, page_start, page_end, quote)
     SELECT $1, $2, $3, $4, c.document_id, c.version_id, c.id, d.title, v.version_no, $7::int, $8::int, $6
       FROM chunks c
       JOIN documents d ON d.id = c.document_id AND d.current_version_id = c.version_id
       JOIN document_versions v ON v.id = c.version_id
      WHERE c.id = $5`,
    [messageId, userId, kind, n, chunk.id, quote, pageStart, pageEnd],
  );
  return r.rowCount ?? 0;
}

/** Narrows a multi-page chunk to the page the quote actually sits on. */
export function pageOfQuote(chunk: Pick<RetrievedChunk, "content" | "pageStart" | "pageEnd" | "pageOffsets">, quote: string): [number | null, number | null] {
  if (chunk.pageStart === null || chunk.pageStart === chunk.pageEnd || chunk.pageOffsets.length === 0) {
    return [chunk.pageStart, chunk.pageEnd];
  }
  const probe = quote.replace(/\s+/g, " ").trim().slice(0, 40).toLowerCase();
  const at = chunk.content.replace(/\s/g, " ").toLowerCase().indexOf(probe);
  if (!probe || at < 0) return [chunk.pageStart, chunk.pageEnd];
  let page = chunk.pageOffsets[0].page;
  for (const o of chunk.pageOffsets) if (o.offset <= at) page = o.page;
  return [page, page];
}

function snippet(s: string): string {
  return s.length > 400 ? `${s.slice(0, 400).replace(/\s+\S*$/, "")}…` : s;
}

export async function getMessage(userId: string, messageId: string) {
  const msgs = await listMessages(userId, null, messageId);
  return msgs[0];
}

export async function listMessages(userId: string, conversationId: string | null, messageId?: string) {
  return withUser(userId, async (db) => {
    const { rows } = await db.query(
      `SELECT m.id, m.role, m.content, m.status, m.meta, m.created_at,
              COALESCE(json_agg(json_build_object(
                'n', c.n, 'kind', c.kind, 'documentId', c.document_id, 'chunkId', c.chunk_id,
                'documentTitle', c.document_title, 'versionNo', c.version_no,
                'pageStart', c.page_start, 'pageEnd', c.page_end, 'quote', c.quote,
                'outdated', (c.chunk_id IS NULL),
                'context', ch.content
              ) ORDER BY c.kind, c.n) FILTER (WHERE c.id IS NOT NULL), '[]') AS citations
         FROM messages m
         LEFT JOIN citations c ON c.message_id = m.id
         LEFT JOIN chunks ch ON ch.id = c.chunk_id
        WHERE ${messageId ? "m.id = $1" : "m.conversation_id = $1"}
        GROUP BY m.id
        ORDER BY m.created_at, m.role DESC`,
      [messageId ?? conversationId],
    );
    return rows.map((r) => ({
      id: r.id as string,
      role: r.role as "user" | "assistant",
      content: r.content as string,
      status: r.status as string,
      meta: r.meta as Record<string, unknown>,
      createdAt: r.created_at as string,
      citations: r.citations as unknown[],
    }));
  });
}
