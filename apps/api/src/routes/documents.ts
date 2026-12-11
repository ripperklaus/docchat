import crypto from "node:crypto";
import { Router } from "express";
import multer from "multer";
import { z } from "zod";
import { config } from "../config.js";
import { withUser, type Db } from "../db/pool.js";
import { detectKind, mimeFor, ParseError } from "../ingest/parsers/index.js";
import { kickWorker } from "../ingest/worker.js";

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.upload.maxBytes, files: 1 } });

export const REDACTED_TEXT = "This answer was removed because a document it relied on was deleted.";

function nameKey(filename: string): string {
  return filename.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
}

function titleFrom(filename: string): string {
  return filename.replace(/\.[a-z0-9]+$/i, "").trim() || filename;
}

/** Multer decodes multipart filenames as latin1; browsers send UTF-8. */
function fixFilename(name: string): string {
  const utf8 = Buffer.from(name, "latin1").toString("utf8");
  return utf8.includes("�") ? name : utf8;
}

export async function listDocuments(db: Db) {
  const { rows } = await db.query(`
    SELECT d.id, d.title, d.created_at, d.updated_at,
           CASE WHEN cv.id IS NULL THEN NULL ELSE json_build_object(
             'id', cv.id, 'versionNo', cv.version_no, 'filename', cv.filename, 'sizeBytes', cv.size_bytes,
             'pageCount', cv.page_count, 'chunkCount', cv.chunk_count, 'warnings', cv.warnings,
             'processedAt', cv.processed_at) END AS current,
           (SELECT json_build_object('id', pv.id, 'versionNo', pv.version_no, 'filename', pv.filename,
                   'status', pv.status, 'error', pv.error, 'createdAt', pv.created_at)
              FROM document_versions pv
             WHERE pv.document_id = d.id AND pv.id IS DISTINCT FROM d.current_version_id
             ORDER BY pv.version_no DESC LIMIT 1) AS pending
      FROM documents d
      LEFT JOIN document_versions cv ON cv.id = d.current_version_id
     ORDER BY d.updated_at DESC`);
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    current: r.current,
    pending: r.pending,
  }));
}

/**
 * Hard delete, including everything derived from the document:
 *  - versions, chunks, embeddings, raw bytes (FK cascades);
 *  - past answers that cited it are redacted (their text came from the document);
 *  - "closest passage" snippets from it are removed from not-found replies.
 */
export async function deleteDocument(db: Db, documentId: string): Promise<boolean> {
  const exists = await db.query(`SELECT 1 FROM documents WHERE id = $1 FOR UPDATE`, [documentId]);
  if (exists.rowCount === 0) return false;
  await db.query(
    `UPDATE messages SET content = $2, status = 'redacted', meta = '{}'::jsonb
      WHERE id IN (SELECT message_id FROM citations WHERE document_id = $1 AND kind = 'cited')`,
    [documentId, REDACTED_TEXT],
  );
  await db.query(
    `DELETE FROM citations WHERE message_id IN (SELECT id FROM messages WHERE status = 'redacted')
        OR document_id = $1`,
    [documentId],
  );
  await db.query(`DELETE FROM documents WHERE id = $1`, [documentId]);
  return true;
}

export function documentsRouter(): Router {
  const r = Router();

  r.get("/", async (req, res) => {
    res.json({ documents: await withUser(req.userId!, listDocuments) });
  });

  r.post("/", upload.single("file"), async (req, res) => {
    const file = req.file;
    if (!file) return res.status(400).json({ error: "No file uploaded (field name must be 'file')." });
    const replaceId = z.string().uuid().optional().safeParse(req.body?.documentId || undefined);
    if (!replaceId.success) return res.status(400).json({ error: "Invalid documentId" });

    const filename = fixFilename(file.originalname).slice(0, 255);
    let kind;
    try {
      kind = detectKind(filename, file.buffer);
    } catch (err) {
      if (err instanceof ParseError) return res.status(400).json({ error: err.message });
      throw err;
    }
    if (file.size === 0) return res.status(400).json({ error: "The file is empty." });
    const sha256 = crypto.createHash("sha256").update(file.buffer).digest("hex");

    const result = await withUser(req.userId!, async (db) => {
      let doc: { id: string; current_sha: string | null } | undefined;
      if (replaceId.data) {
        doc = (
          await db.query(
            `SELECT d.id, cv.sha256 AS current_sha FROM documents d
               LEFT JOIN document_versions cv ON cv.id = d.current_version_id
              WHERE d.id = $1 FOR UPDATE OF d`,
            [replaceId.data],
          )
        ).rows[0];
        if (!doc) return { status: 404 as const, body: { error: "Document not found" } };
      } else {
        // Same filename as an existing document → it's a new version of that document.
        doc = (
          await db.query(
            `SELECT d.id, cv.sha256 AS current_sha FROM documents d
               LEFT JOIN document_versions cv ON cv.id = d.current_version_id
              WHERE d.name_key = $1 FOR UPDATE OF d`,
            [nameKey(filename)],
          )
        ).rows[0];
      }
      if (doc?.current_sha === sha256) {
        return { status: 409 as const, body: { error: "This file is identical to the current version." } };
      }
      let isNewVersion = true;
      if (!doc) {
        isNewVersion = false;
        doc = (
          await db.query(
            `INSERT INTO documents (user_id, title, name_key) VALUES ($1, $2, $3) RETURNING id, NULL AS current_sha`,
            [req.userId, titleFrom(filename), nameKey(filename)],
          )
        ).rows[0];
      }
      const { rows } = await db.query<{ next: number }>(
        `SELECT COALESCE(MAX(version_no), 0) + 1 AS next FROM document_versions WHERE document_id = $1`,
        [doc!.id],
      );
      // Version numbers must stay monotonic even after older versions are purged.
      const current = await db.query<{ n: number | null }>(
        `SELECT cv.version_no AS n FROM documents d LEFT JOIN document_versions cv ON cv.id = d.current_version_id WHERE d.id = $1`,
        [doc!.id],
      );
      const versionNo = Math.max(rows[0].next, (current.rows[0]?.n ?? 0) + 1);
      await db.query(
        `INSERT INTO document_versions (document_id, user_id, version_no, filename, mime_type, size_bytes, sha256, raw)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [doc!.id, req.userId, versionNo, filename, mimeFor(kind), file.size, sha256, file.buffer],
      );
      await db.query(`UPDATE documents SET updated_at = now() WHERE id = $1`, [doc!.id]);
      const all = await listDocuments(db);
      return {
        status: 202 as const,
        body: { document: all.find((d) => d.id === doc!.id), isNewVersion },
      };
    });
    if (result.status === 202) kickWorker();
    res.status(result.status).json(result.body);
  });

  r.delete("/:id", async (req, res) => {
    const id = z.string().uuid().safeParse(req.params.id);
    if (!id.success) return res.status(404).json({ error: "Document not found" });
    const deleted = await withUser(req.userId!, (db) => deleteDocument(db, id.data));
    if (!deleted) return res.status(404).json({ error: "Document not found" });
    res.status(204).end();
  });

  return r;
}
