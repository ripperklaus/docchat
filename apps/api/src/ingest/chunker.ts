import type { Block } from "./parsers/types.js";

export interface Chunk {
  ordinal: number;
  content: string;
  heading: string | null;
  pageStart: number | null;
  pageEnd: number | null;
  isTable: boolean;
  /** Where each page starts inside `content`, so a quote can be traced to its exact page. */
  pageOffsets: { offset: number; page: number }[];
}

const TEXT_TARGET = 1400;
const TEXT_MAX = 2000;
const OVERLAP = 250;
const TABLE_TARGET = 1800;

export function renderRow(cells: string[]): string {
  return `| ${cells.map((c) => c.replace(/\|/g, "/")).join(" | ")} |`;
}

/**
 * Structure-aware chunking:
 *  - text is packed by paragraph/sentence up to ~1400 chars with a small sentence-aligned overlap;
 *  - headings start a new chunk and are remembered as context for the chunks under them;
 *  - tables are never split mid-row, and every continuation chunk repeats the header row,
 *    so "Q3 | 4.2" is never separated from the column names that give it meaning;
 *  - a table that continues onto the next PDF page (same column count, nothing in between) is merged.
 */
export function chunkBlocks(input: Block[]): Chunk[] {
  const blocks = mergeTablesAcrossPages(input);
  const chunks: Chunk[] = [];
  let heading: string | null = null;
  let buf: string[] = [];
  let bufLen = 0;
  let pages: (number | null)[] = [];
  let lastShortText: string | null = null;

  const push = (content: string, ps: (number | null)[], isTable: boolean, offsets: { offset: number; page: number }[] = []) => {
    const nums = ps.filter((p): p is number => p !== null);
    chunks.push({
      ordinal: chunks.length,
      pageOffsets: offsets,
      content: content.trim(),
      heading,
      pageStart: nums.length ? Math.min(...nums) : null,
      pageEnd: nums.length ? Math.max(...nums) : null,
      isTable,
    });
  };

  const flushText = (keepOverlap: boolean) => {
    if (!buf.length) return;
    const content = buf.join("\n\n");
    const offsets: { offset: number; page: number }[] = [];
    let at = 0;
    buf.forEach((piece, i) => {
      const page = pages[i];
      if (page !== null && page !== undefined && offsets.at(-1)?.page !== page) offsets.push({ offset: at, page });
      at += piece.length + 2;
    });
    push(content, pages, false, offsets);
    if (keepOverlap) {
      const tail = overlapTail(content);
      const lastPage = pages.at(-1) ?? null;
      buf = tail ? [tail] : [];
      bufLen = tail.length;
      pages = tail ? [lastPage] : [];
    } else {
      buf = [];
      bufLen = 0;
      pages = [];
    }
  };

  for (const block of blocks) {
    if (block.kind === "heading") {
      flushText(false);
      heading = block.text.slice(0, 200);
      lastShortText = null;
      continue;
    }
    if (block.kind === "table") {
      flushText(false);
      const caption = lastShortText;
      for (const piece of packTable(block.rows, caption)) push(piece, [block.page], true, block.page !== null ? [{ offset: 0, page: block.page }] : []);
      lastShortText = null;
      continue;
    }
    lastShortText = block.text.length < 200 ? block.text : null;
    const pieces = block.text.length > TEXT_MAX ? splitSentences(block.text, TEXT_TARGET) : [block.text];
    for (const piece of pieces) {
      if (bufLen > 0 && bufLen + piece.length > TEXT_TARGET) flushText(true);
      buf.push(piece);
      bufLen += piece.length + 2;
      pages.push(block.page);
    }
  }
  flushText(false);
  return chunks.filter((c) => c.content.length > 0).map((c, i) => ({ ...c, ordinal: i }));
}

function packTable(rows: string[][], caption: string | null): string[] {
  if (rows.length === 0) return [];
  const header = renderRow(rows[0]);
  const prefix = caption ? `${caption}\n` : "";
  const out: string[] = [];
  let current: string[] = [header];
  let len = header.length + prefix.length;
  for (const row of rows.slice(1)) {
    const line = renderRow(row);
    if (current.length > 1 && len + line.length > TABLE_TARGET) {
      out.push(prefix + current.join("\n"));
      current = [header];
      len = header.length + prefix.length;
    }
    current.push(line);
    len += line.length + 1;
  }
  out.push(prefix + current.join("\n"));
  return out;
}

function mergeTablesAcrossPages(blocks: Block[]): Block[] {
  const out: Block[] = [];
  for (const b of blocks) {
    const prev = out.at(-1);
    if (
      b.kind === "table" &&
      prev?.kind === "table" &&
      prev.page !== null &&
      b.page === prev.page + 1 &&
      b.rows[0]?.length === prev.rows[0]?.length
    ) {
      // If the next page repeats the header, drop the duplicate.
      const rows = renderRow(b.rows[0]) === renderRow(prev.rows[0]) ? b.rows.slice(1) : b.rows;
      out[out.length - 1] = { ...prev, rows: [...prev.rows, ...rows] };
      continue;
    }
    out.push(b.kind === "table" ? { ...b, rows: [...b.rows] } : b);
  }
  return out;
}

export function splitSentences(text: string, target: number): string[] {
  const sentences = text.match(/[^.!?]+(?:[.!?]+["')\]]*\s*|$)/g) ?? [text];
  const out: string[] = [];
  let cur = "";
  for (const s of sentences) {
    if (cur && cur.length + s.length > target) {
      out.push(cur.trim());
      cur = "";
    }
    // A single monster "sentence" (e.g. no punctuation) is hard-split on whitespace.
    if (s.length > TEXT_MAX) {
      for (let i = 0; i < s.length; i += target) out.push(s.slice(i, i + target).trim());
      continue;
    }
    cur += s;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.filter(Boolean);
}

function overlapTail(content: string): string {
  const sentences = content.match(/[^.!?]+(?:[.!?]+["')\]]*\s*|$)/g) ?? [];
  let tail = "";
  for (let i = sentences.length - 1; i >= 0; i--) {
    const next = sentences[i] + tail;
    if (next.length > OVERLAP) break;
    tail = next;
  }
  return tail.trim();
}
