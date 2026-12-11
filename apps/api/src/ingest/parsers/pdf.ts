import { config } from "../../config.js";
import { ParseError, type Block, type ParsedDocument } from "./types.js";

/**
 * Layout-aware PDF extraction.
 * pdf.js gives positioned text fragments; we rebuild lines from y coordinates and cells from
 * horizontal gaps, so tables come out as rows of cells instead of a word soup.
 */

interface Item {
  str: string;
  x: number;
  y: number;
  w: number;
  size: number;
}
interface Cell {
  text: string;
  x: number;
  xEnd: number;
}
export interface Line {
  y: number;
  size: number;
  cells: Cell[];
}

type PdfJs = typeof import("pdfjs-dist/legacy/build/pdf.mjs");
let pdfjsPromise: Promise<PdfJs> | null = null;
function loadPdfJs(): Promise<PdfJs> {
  pdfjsPromise ??= import("pdfjs-dist/legacy/build/pdf.mjs");
  return pdfjsPromise;
}

export async function parsePdf(data: Buffer): Promise<ParsedDocument> {
  const pdfjs = await loadPdfJs();
  let doc;
  try {
    doc = await pdfjs.getDocument({
      data: new Uint8Array(data),
      isEvalSupported: false,
      disableFontFace: true,
      useSystemFonts: false,
      verbosity: 0,
    }).promise;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/password/i.test(msg)) throw new ParseError("This PDF is password-protected. Remove the password and upload it again.");
    throw new ParseError(`Could not read this PDF (${msg.slice(0, 120)}).`);
  }

  if (doc.numPages > config.upload.maxPages) {
    throw new ParseError(`This PDF has ${doc.numPages} pages; the limit is ${config.upload.maxPages}.`);
  }

  const pages: { lines: Line[]; width: number }[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const width = page.getViewport({ scale: 1 }).width;
    const content = await page.getTextContent();
    const items: Item[] = [];
    for (const raw of content.items) {
      if (!("str" in raw) || !raw.str.trim()) continue;
      const [, , c, d, e, f] = raw.transform as number[];
      const size = Math.max(raw.height || 0, Math.hypot(c, d)) || 10;
      items.push({ str: raw.str, x: e, y: f, w: raw.width, size });
    }
    pages.push({ lines: splitColumns(buildLines(items), width), width });
    page.cleanup();
  }
  await doc.destroy();

  const warnings: string[] = [];
  const emptyPages = pages.map((p, i) => (charCount(p.lines) < 20 ? i + 1 : 0)).filter(Boolean);
  if (emptyPages.length === pages.length) {
    throw new ParseError(
      "No extractable text found. This looks like a scanned/image-only PDF, and OCR isn't supported yet.",
    );
  }
  if (emptyPages.length > 0) {
    warnings.push(
      `${emptyPages.length} page(s) had no extractable text (scanned images?) and can't be searched: ${summarisePages(emptyPages)}.`,
    );
  }

  removeRepeatedHeadersFooters(pages.map((p) => p.lines));

  const bodySize = medianSize(pages.flatMap((p) => p.lines));
  const blocks: Block[] = [];
  pages.forEach((p, i) => blocks.push(...linesToBlocks(p.lines, i + 1, bodySize)));
  return { pageCount: pages.length, blocks, warnings };
}

export function buildLines(items: Item[]): Line[] {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const rows: Item[][] = [];
  for (const it of sorted) {
    const row = rows.at(-1);
    if (row && Math.abs(row[0].y - it.y) <= 0.45 * Math.min(row[0].size, it.size)) row.push(it);
    else rows.push([it]);
  }
  return rows.map((row) => {
    row.sort((a, b) => a.x - b.x);
    const size = Math.max(...row.map((r) => r.size));
    const cells: Cell[] = [];
    for (const it of row) {
      const cell = cells.at(-1);
      const gap = cell ? it.x - cell.xEnd : Infinity;
      if (!cell || gap > Math.max(1.0 * it.size, 8)) {
        cells.push({ text: it.str.trim(), x: it.x, xEnd: it.x + it.w });
      } else {
        const joiner = gap > 0.12 * it.size && !cell.text.endsWith(" ") ? " " : "";
        cell.text = (cell.text + joiner + it.str).replace(/\s+/g, " ").trim();
        cell.xEnd = Math.max(cell.xEnd, it.x + it.w);
      }
    }
    return { y: row[0].y, size, cells: mergeListMarkers(cells.filter((c) => c.text)) };
  });
}

// "•", "–", "1.", "a)", "(iv)": list markers that PDFs often place with a wide gap before the item text.
const LIST_MARKER = /^(?:[•◦▪▫●○■□‣⁃∙·*–—-]|\(?(?:\d{1,3}|[a-zA-Z]|[ivxlcdm]{1,6})[.)])$/;

/** A list marker followed by its text is one cell ("• LangFuse docs"), not a two-column table row. */
export function mergeListMarkers(cells: Cell[]): Cell[] {
  const out: Cell[] = [];
  for (const c of cells) {
    const prev = out.at(-1);
    if (prev && LIST_MARKER.test(prev.text)) {
      prev.text = `${prev.text} ${c.text}`;
      prev.xEnd = c.xEnd;
    } else {
      out.push({ ...c });
    }
  }
  return out;
}

/** Two-column page layouts would otherwise look like a 2-column table spanning the page. */
export function splitColumns(lines: Line[], pageWidth: number): Line[] {
  const mid = pageWidth / 2;
  const isColumnLine = (l: Line) =>
    l.cells.length === 2 &&
    l.cells[0].xEnd < mid + pageWidth * 0.05 &&
    Math.abs(l.cells[1].x - mid) < pageWidth * 0.15 &&
    l.cells[0].text.length > 20 &&
    l.cells[1].text.length > 20;
  const candidates = lines.filter(isColumnLine);
  if (candidates.length < 6 || candidates.length < lines.length * 0.4) return lines;
  const splitX = Math.min(...candidates.map((l) => l.cells[1].x)) - 1;
  const left: Line[] = [];
  const right: Line[] = [];
  for (const l of lines) {
    // A line with a cell crossing the gutter (title, full-width caption) stays whole in the left flow.
    if (l.cells.some((c) => c.x < splitX && c.xEnd > splitX + 2)) {
      left.push(l);
      continue;
    }
    const lc = l.cells.filter((c) => c.x < splitX);
    const rc = l.cells.filter((c) => c.x >= splitX);
    if (lc.length) left.push({ ...l, cells: lc });
    if (rc.length) right.push({ ...l, cells: rc });
  }
  return [...left, ...right];
}

function charCount(lines: Line[]): number {
  return lines.reduce((n, l) => n + l.cells.reduce((m, c) => m + c.text.length, 0), 0);
}

function medianSize(lines: Line[]): number {
  const sizes = lines.map((l) => l.size).sort((a, b) => a - b);
  return sizes[Math.floor(sizes.length / 2)] ?? 10;
}

function lineText(l: Line): string {
  return l.cells.map((c) => c.text).join("  ");
}

/** Drops running headers/footers ("ACME Corp — Confidential", "Page 3 of 40") that repeat on most pages. */
export function removeRepeatedHeadersFooters(pages: Line[][]): void {
  if (pages.length < 4) return;
  const key = (l: Line) => lineText(l).toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
  const counts = new Map<string, number>();
  for (const lines of pages) {
    const edge = new Set([...lines.slice(0, 2), ...lines.slice(-2)].map(key));
    for (const k of edge) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const threshold = Math.max(3, Math.ceil(pages.length * 0.5));
  const repeated = new Set([...counts].filter(([k, n]) => n >= threshold && k.length < 150).map(([k]) => k));
  if (repeated.size === 0) return;
  for (const lines of pages) {
    const edgeIdx = new Set([0, 1, lines.length - 2, lines.length - 1]);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (edgeIdx.has(i) && repeated.has(key(lines[i]))) lines.splice(i, 1);
    }
  }
}

export function linesToBlocks(lines: Line[], page: number, bodySize: number): Block[] {
  const blocks: Block[] = [];
  let para: string[] = [];
  let prev: Line | null = null;

  const flush = () => {
    if (para.length) blocks.push({ kind: "text", page, text: joinParagraph(para) });
    para = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    // Table: a run of >= 2 consecutive multi-cell lines without big vertical jumps.
    if (l.cells.length >= 2) {
      let j = i;
      while (
        j + 1 < lines.length &&
        lines[j + 1].cells.length >= 2 &&
        Math.abs(lines[j].y - lines[j + 1].y) < 3.5 * Math.max(lines[j].size, lines[j + 1].size)
      ) {
        j++;
      }
      if (j > i) {
        flush();
        blocks.push({ kind: "table", page, rows: lines.slice(i, j + 1).map((r) => r.cells.map((c) => c.text)) });
        prev = lines[j];
        i = j;
        continue;
      }
    }
    const text = lineText(l);
    const isHeading = l.size >= bodySize * 1.18 && text.length < 120 && l.cells.length === 1;
    if (isHeading) {
      flush();
      const last = blocks.at(-1);
      // Multi-line headings at the same size merge.
      if (last?.kind === "heading" && prev && Math.abs(prev.size - l.size) < 0.5) last.text += ` ${text}`;
      else blocks.push({ kind: "heading", page, text });
      prev = l;
      continue;
    }
    if (prev && Math.abs(prev.y - l.y) > 1.7 * Math.max(prev.size, l.size)) flush();
    para.push(text);
    prev = l;
  }
  flush();
  return blocks;
}

function joinParagraph(lines: string[]): string {
  let out = "";
  for (const line of lines) {
    if (!out) out = line;
    else if (/[a-z]-$/.test(out) && /^[a-z]/.test(line)) out = out.slice(0, -1) + line;
    else out += ` ${line}`;
  }
  return out.replace(/\s+/g, " ").trim();
}

function summarisePages(pages: number[]): string {
  return pages.length > 12 ? `${pages.slice(0, 12).join(", ")}…` : pages.join(", ");
}
