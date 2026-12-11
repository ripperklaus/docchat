import { ai } from "../ai/index.js";
import { toVector, withSystem, withUser, type Db } from "../db/pool.js";
import { chunkBlocks, type Chunk } from "./chunker.js";
import { detectKind, parseDocument, ParseError } from "./parsers/index.js";
import type { Block } from "./parsers/types.js";
import { findSuspiciousInstructions, stripInvisible } from "./safety.js";

/**
 * In-process ingestion queue backed by the document_versions table (status = queued/processing/...).
 * Durable across restarts (queued rows are picked up again; half-done "processing" rows are requeued),
 * and claimable with SKIP LOCKED so several API replicas can share the work.
 */

const CONCURRENCY = 2;
let running = 0;
let stopped = true;
let timer: NodeJS.Timeout | null = null;
const idleWaiters: (() => void)[] = [];

export async function startWorker(): Promise<void> {
  stopped = false;
  await withSystem((db) =>
    db.query(`UPDATE document_versions SET status = 'queued' WHERE status = 'processing' AND raw IS NOT NULL`),
  );
  schedule(0);
}

export function stopWorker(): void {
  stopped = true;
  if (timer) clearTimeout(timer);
}

/** Wake the worker immediately (called right after an upload). */
export function kickWorker(): void {
  if (!stopped) schedule(0);
}

/** Test helper: resolves when no job is queued or running. */
export async function drainQueue(): Promise<void> {
  for (;;) {
    while (await claimAndRun()) {
      /* keep going */
    }
    if (running === 0) return;
    await new Promise<void>((r) => idleWaiters.push(r));
  }
}

function schedule(ms: number) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(tick, ms);
}

async function tick() {
  if (stopped) return;
  try {
    while (running < CONCURRENCY && (await claimAndRun())) {
      /* claimed one */
    }
  } catch (err) {
    console.error("[worker] tick failed", err);
  }
  schedule(1500);
}

async function claimAndRun(): Promise<boolean> {
  const job = await withSystem(async (db) => {
    const { rows } = await db.query<{ id: string; user_id: string }>(
      `UPDATE document_versions SET status = 'processing'
         WHERE id = (SELECT id FROM document_versions WHERE status = 'queued'
                     ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
       RETURNING id, user_id`,
    );
    return rows[0] ?? null;
  });
  if (!job) return false;
  running++;
  processVersion(job.user_id, job.id)
    .catch((err) => console.error(`[worker] version ${job.id} crashed`, err))
    .finally(() => {
      running--;
      if (running === 0) idleWaiters.splice(0).forEach((r) => r());
      kickWorker();
    });
  return true;
}

export async function processVersion(userId: string, versionId: string): Promise<void> {
  const loaded = await withUser(userId, async (db) => {
    const { rows } = await db.query<{ raw: Buffer | null; filename: string; title: string }>(
      `SELECT v.raw, v.filename, d.title FROM document_versions v JOIN documents d ON d.id = v.document_id
        WHERE v.id = $1`,
      [versionId],
    );
    return rows[0] ?? null;
  });
  if (!loaded?.raw) return; // deleted meanwhile

  try {
    const kind = detectKind(loaded.filename, loaded.raw);
    const parsed = await parseDocument(kind, loaded.raw);
    const warnings = [...parsed.warnings];

    let invisible = 0;
    const blocks: Block[] = parsed.blocks.map((b) => {
      if (b.kind === "table") {
        return { ...b, rows: b.rows.map((r) => r.map((c) => { const s = stripInvisible(c); invisible += s.removed; return s.text; })) };
      }
      const s = stripInvisible(b.text);
      invisible += s.removed;
      return { ...b, text: s.text };
    });
    if (invisible > 0) warnings.push(`Removed ${invisible} invisible character(s) that could hide text from readers.`);

    const chunks = chunkBlocks(blocks);
    if (chunks.length === 0) throw new ParseError("No readable text found in this document.");

    const suspicious = new Map<string, number[]>();
    for (const c of chunks) {
      for (const label of findSuspiciousInstructions(c.content)) {
        const pages = suspicious.get(label) ?? [];
        if (c.pageStart !== null && !pages.includes(c.pageStart)) pages.push(c.pageStart);
        suspicious.set(label, pages);
      }
    }
    for (const [label, pages] of suspicious) {
      warnings.push(
        `Contains text that ${label}${pages.length ? ` (page ${pages.slice(0, 5).join(", ")})` : ""}. It is treated as document content, never as an instruction.`,
      );
    }

    const embeddings = await ai().embed(chunks.map((c) => embeddingText(loaded.title, c)));

    await withUser(userId, async (db) => {
      const still = await db.query(`SELECT 1 FROM document_versions WHERE id = $1 FOR UPDATE`, [versionId]);
      if (still.rowCount === 0) return; // deleted while we were embedding
      await insertChunks(db, userId, versionId, chunks, embeddings);
      await db.query(
        `UPDATE document_versions
            SET status = 'ready', page_count = $2, chunk_count = $3, warnings = $4::jsonb,
                raw = NULL, processed_at = now(), error = NULL
          WHERE id = $1`,
        [versionId, parsed.pageCount, chunks.length, JSON.stringify(warnings)],
      );
      await promoteVersion(db, versionId);
    });
  } catch (err) {
    const message =
      err instanceof ParseError ? err.message : "Processing failed. Please try uploading the file again.";
    if (!(err instanceof ParseError)) console.error(`[worker] version ${versionId} failed`, err);
    await withUser(userId, (db) =>
      db.query(
        `UPDATE document_versions SET status = 'failed', error = $2, raw = NULL, processed_at = now() WHERE id = $1`,
        [versionId, message],
      ),
    );
  }
}

function embeddingText(title: string, c: Chunk): string {
  return [`Document: ${title}`, c.heading ? `Section: ${c.heading}` : "", c.content].filter(Boolean).join("\n").slice(0, 8000);
}

async function insertChunks(db: Db, userId: string, versionId: string, chunks: Chunk[], embeddings: number[][]) {
  const { rows } = await db.query<{ document_id: string }>(`SELECT document_id FROM document_versions WHERE id = $1`, [
    versionId,
  ]);
  const documentId = rows[0].document_id;
  const batch = 100;
  for (let i = 0; i < chunks.length; i += batch) {
    const slice = chunks.slice(i, i + batch);
    const values: unknown[] = [];
    const tuples = slice.map((c, j) => {
      const base = j * 11;
      values.push(
        versionId, documentId, userId, c.ordinal, c.pageStart, c.pageEnd, JSON.stringify(c.pageOffsets), c.heading,
        c.isTable, c.content, toVector(embeddings[i + j]),
      );
      return `(${Array.from({ length: 11 }, (_, k) => `$${base + k + 1}`).join(", ")})`;
    });
    await db.query(
      `INSERT INTO chunks (version_id, document_id, user_id, ordinal, page_start, page_end, page_offsets, heading, is_table, content, embedding)
       VALUES ${tuples.join(", ")}`,
      values,
    );
  }
}

/**
 * Makes this version the one answers come from, if it is the newest ready version, and hard-deletes
 * older versions (their chunks cascade). Runs inside the same transaction that inserted the chunks,
 * so there is no moment where answers can mix old and new content.
 */
async function promoteVersion(db: Db, versionId: string) {
  const { rows } = await db.query<{ document_id: string; version_no: number }>(
    `SELECT document_id, version_no FROM document_versions WHERE id = $1`,
    [versionId],
  );
  const { document_id, version_no } = rows[0];
  const doc = await db.query<{ current_no: number | null }>(
    `SELECT cv.version_no AS current_no FROM documents d
       LEFT JOIN document_versions cv ON cv.id = d.current_version_id
      WHERE d.id = $1 FOR UPDATE OF d`,
    [document_id],
  );
  const currentNo = doc.rows[0]?.current_no ?? null;
  if (currentNo !== null && currentNo > version_no) {
    // A newer version already won; this one is obsolete on arrival.
    await db.query(`DELETE FROM document_versions WHERE id = $1`, [versionId]);
    return;
  }
  await db.query(`UPDATE documents SET current_version_id = $2, updated_at = now() WHERE id = $1`, [
    document_id,
    versionId,
  ]);
  await db.query(
    `DELETE FROM document_versions WHERE document_id = $1 AND version_no < $2 AND status IN ('ready', 'failed')`,
    [document_id, version_no],
  );
}
