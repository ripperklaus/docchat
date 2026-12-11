import type { Block, ParsedDocument } from "./types.js";

export function decodeText(data: Buffer): string {
  const utf8 = data.toString("utf8").replace(/^﻿/, "");
  const bad = (utf8.match(/�/g) ?? []).length;
  return bad > utf8.length * 0.01 ? data.toString("latin1") : utf8;
}

/** Plain text and Markdown. Markdown headings and pipe tables are recognised. */
export function parseText(data: Buffer, markdown: boolean): ParsedDocument {
  const lines = decodeText(data).replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let para: string[] = [];
  let table: string[][] = [];
  const flushPara = () => {
    const t = para.join(" ").replace(/\s+/g, " ").trim();
    if (t) blocks.push({ kind: "text", page: null, text: t });
    para = [];
  };
  const flushTable = () => {
    if (table.length) blocks.push({ kind: "table", page: null, rows: table });
    table = [];
  };

  for (const raw of lines) {
    const line = raw.trimEnd();
    if (markdown && /^\s*\|.*\|\s*$/.test(line)) {
      flushPara();
      if (/^\s*\|[\s:|-]+\|\s*$/.test(line)) continue; // |---|---| separator
      table.push(line.trim().slice(1, -1).split("|").map((c) => c.trim()));
      continue;
    }
    flushTable();
    const heading = markdown ? line.match(/^#{1,6}\s+(.*)$/) : null;
    if (heading) {
      flushPara();
      blocks.push({ kind: "heading", page: null, text: heading[1].trim() });
    } else if (!line.trim()) {
      flushPara();
    } else {
      para.push(line.trim());
    }
  }
  flushPara();
  flushTable();
  return { pageCount: null, blocks, warnings: [] };
}

/** CSV → one table block (the chunker repeats the header row in every chunk). */
export function parseCsv(data: Buffer): ParsedDocument {
  const text = decodeText(data).replace(/\r\n?/g, "\n");
  const delimiter = (text.split("\n")[0].match(/;/g)?.length ?? 0) > (text.split("\n")[0].match(/,/g)?.length ?? 0) ? ";" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delimiter) {
      row.push(cell.trim());
      cell = "";
    } else if (ch === "\n") {
      row.push(cell.trim());
      if (row.some(Boolean)) rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  row.push(cell.trim());
  if (row.some(Boolean)) rows.push(row);
  return { pageCount: null, blocks: rows.length ? [{ kind: "table", page: null, rows }] : [], warnings: [] };
}
