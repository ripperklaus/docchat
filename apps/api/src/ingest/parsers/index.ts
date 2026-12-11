import { parseDocx } from "./docx.js";
import { parsePdf } from "./pdf.js";
import { parseCsv, parseText } from "./text.js";
import { ParseError, type ParsedDocument } from "./types.js";

export type FileKind = "pdf" | "docx" | "markdown" | "text" | "csv";

export const ACCEPTED_EXTENSIONS = [".pdf", ".docx", ".md", ".markdown", ".txt", ".csv"];

/** Decides the file type from its extension AND its first bytes, so a renamed binary can't slip through. */
export function detectKind(filename: string, data: Buffer): FileKind {
  const ext = filename.toLowerCase().match(/\.[a-z0-9]+$/)?.[0] ?? "";
  const head = data.subarray(0, 8).toString("latin1");
  if (ext === ".pdf") {
    if (!head.startsWith("%PDF")) throw new ParseError("This file has a .pdf name but isn't a PDF.");
    return "pdf";
  }
  if (ext === ".docx") {
    if (!head.startsWith("PK")) throw new ParseError("This file has a .docx name but isn't a Word document.");
    return "docx";
  }
  if ([".md", ".markdown", ".txt", ".csv"].includes(ext)) {
    if (data.subarray(0, 4096).includes(0)) throw new ParseError("This looks like a binary file, not text.");
    return ext === ".csv" ? "csv" : ext === ".md" || ext === ".markdown" ? "markdown" : "text";
  }
  throw new ParseError(`Unsupported file type "${ext || filename}". Supported: ${ACCEPTED_EXTENSIONS.join(", ")}.`);
}

export function mimeFor(kind: FileKind): string {
  return {
    pdf: "application/pdf",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    markdown: "text/markdown",
    text: "text/plain",
    csv: "text/csv",
  }[kind];
}

export async function parseDocument(kind: FileKind, data: Buffer): Promise<ParsedDocument> {
  const parsed =
    kind === "pdf"
      ? await parsePdf(data)
      : kind === "docx"
        ? await parseDocx(data)
        : kind === "csv"
          ? parseCsv(data)
          : parseText(data, kind === "markdown");
  const textLength = parsed.blocks.reduce(
    (n, b) => n + (b.kind === "table" ? b.rows.flat().join(" ").length : b.text.length),
    0,
  );
  if (textLength < 20) throw new ParseError("No readable text found in this document.");
  return parsed;
}

export { ParseError };
