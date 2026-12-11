import { config } from "../config.js";
import { toVector, type Db } from "../db/pool.js";

export interface RetrievedChunk {
  id: string;
  documentId: string;
  versionId: string;
  versionNo: number;
  title: string;
  heading: string | null;
  content: string;
  pageStart: number | null;
  pageEnd: number | null;
  pageOffsets: { offset: number; page: number }[];
  isTable: boolean;
  similarity: number | null;
  keywordRank: number | null;
  score: number;
}

/**
 * Hybrid retrieval over the user's CURRENT document versions only.
 *  - Dense: exact cosine KNN with pgvector (no ANN index → no recall loss from post-filtering by user).
 *  - Sparse: Postgres full-text search with an OR-query, which catches exact figures, IDs, clause numbers.
 *  - Fused with Reciprocal Rank Fusion (k = 60).
 * `db` must be a withUser() transaction: RLS restricts every row to the caller, and we filter explicitly too.
 */
export async function retrieve(
  db: Db,
  userId: string,
  query: string,
  queryEmbedding: number[],
  documentIds: string[] | null,
): Promise<RetrievedChunk[]> {
  const k = config.rag.candidatesPerRetriever;
  const scope = documentIds && documentIds.length ? documentIds : null;

  const base = (extraFrom = "") => `
    FROM ${extraFrom}chunks c
    JOIN documents d ON d.id = c.document_id AND d.current_version_id = c.version_id
    JOIN document_versions v ON v.id = c.version_id
    WHERE c.user_id = $1 AND ($2::uuid[] IS NULL OR d.id = ANY($2::uuid[]))`;
  const cols = `c.id, c.document_id, c.version_id, v.version_no, d.title, c.heading, c.content,
                c.page_start, c.page_end, c.page_offsets, c.is_table`;

  const dense = await db.query(
    `SELECT ${cols}, 1 - (c.embedding <=> $3::vector) AS similarity
     ${base()}
     ORDER BY c.embedding <=> $3::vector
     LIMIT ${k}`,
    [userId, scope, toVector(queryEmbedding)],
  );

  const sparse = await db.query(
    `WITH q AS (
       SELECT CASE WHEN plainto_tsquery('english', $3)::text = '' THEN NULL
              ELSE replace(plainto_tsquery('english', $3)::text, '&', '|')::tsquery END AS tsq
     )
     SELECT ${cols}, ts_rank_cd(c.tsv, q.tsq, 32) AS rank
     ${base("q, ")} AND q.tsq IS NOT NULL AND c.tsv @@ q.tsq
     ORDER BY rank DESC
     LIMIT ${k}`,
    [userId, scope, query],
  );

  const byId = new Map<string, RetrievedChunk>();
  dense.rows.forEach((r, i) => {
    const c = byId.get(r.id) ?? toChunk(r);
    c.similarity = Number(r.similarity);
    c.score += 1 / (60 + i + 1);
    byId.set(c.id, c);
  });
  sparse.rows.forEach((r, i) => {
    const c = byId.get(r.id) ?? toChunk(r);
    c.keywordRank = Number(r.rank);
    c.score += 1 / (60 + i + 1);
    byId.set(c.id, c);
  });
  return [...byId.values()].sort((a, b) => b.score - a.score);
}

function toChunk(r: Record<string, unknown>): RetrievedChunk {
  return {
    id: r.id as string,
    documentId: r.document_id as string,
    versionId: r.version_id as string,
    versionNo: r.version_no as number,
    title: r.title as string,
    heading: (r.heading as string) ?? null,
    content: r.content as string,
    pageStart: (r.page_start as number) ?? null,
    pageEnd: (r.page_end as number) ?? null,
    pageOffsets: (r.page_offsets as { offset: number; page: number }[]) ?? [],
    isTable: r.is_table as boolean,
    similarity: null,
    keywordRank: null,
    score: 0,
  };
}

/** Questions about a whole document ("what is this about?", "summarise it") rather than a specific fact. */
export function isOverviewQuestion(q: string): boolean {
  return /\b(summar(y|ise|ize)|overview|gist|tl;?dr|key (points|takeaways)|main points|context of|what('s| is) (this|the|that) (doc|document|file|pdf|report|paper)|what (is|are) (this|these|the) (doc|document|file|pdf)s? about|about this (doc|document|file|pdf)|describe (this|the) (doc|document|file|pdf))/i.test(
    q,
  );
}

/**
 * For overview questions, similarity search has nothing specific to match, so we read the start of the
 * document(s) in order instead: title, introduction and first sections are where a document says what it is.
 */
export async function leadingChunks(db: Db, userId: string, documentIds: string[], limit: number): Promise<RetrievedChunk[]> {
  if (documentIds.length === 0) return [];
  const perDoc = Math.max(1, Math.floor(limit / documentIds.length));
  const { rows } = await db.query(
    `SELECT * FROM (
       SELECT c.id, c.document_id, c.version_id, v.version_no, d.title, c.heading, c.content,
              c.page_start, c.page_end, c.page_offsets, c.is_table, c.ordinal,
              row_number() OVER (PARTITION BY c.document_id ORDER BY c.ordinal) AS rn
         FROM chunks c
         JOIN documents d ON d.id = c.document_id AND d.current_version_id = c.version_id
         JOIN document_versions v ON v.id = c.version_id
        WHERE c.user_id = $1 AND d.id = ANY($2::uuid[])
     ) t WHERE rn <= $3
     ORDER BY array_position($2::uuid[], document_id), ordinal`,
    [userId, documentIds, perDoc],
  );
  return rows.map(toChunk);
}
