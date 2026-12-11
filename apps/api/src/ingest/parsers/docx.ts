import mammoth from "mammoth";
import { parse, type HTMLElement, NodeType } from "node-html-parser";
import { ParseError, type Block, type ParsedDocument } from "./types.js";

/** DOCX → HTML (mammoth) → blocks. Keeps headings, paragraphs, list items and tables. DOCX has no pages. */
export async function parseDocx(data: Buffer): Promise<ParsedDocument> {
  let html: string;
  try {
    html = (await mammoth.convertToHtml({ buffer: data })).value;
  } catch (err) {
    throw new ParseError(`Could not read this Word document (${(err as Error).message.slice(0, 120)}).`);
  }
  const root = parse(html);
  const blocks: Block[] = [];
  walk(root, blocks);
  return { pageCount: null, blocks, warnings: ["Word documents have no fixed pages, so citations point to sections instead."] };
}

function clean(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function walk(node: HTMLElement, blocks: Block[]): void {
  for (const child of node.childNodes) {
    if (child.nodeType !== NodeType.ELEMENT_NODE) {
      const t = clean(child.text);
      if (t) blocks.push({ kind: "text", page: null, text: t });
      continue;
    }
    const el = child as HTMLElement;
    const tag = el.tagName?.toLowerCase();
    if (/^h[1-6]$/.test(tag)) {
      const t = clean(el.text);
      if (t) blocks.push({ kind: "heading", page: null, text: t });
    } else if (tag === "table") {
      const rows = el
        .querySelectorAll("tr")
        .map((tr) => tr.querySelectorAll("td, th").map((td) => clean(td.text)))
        .filter((r) => r.some(Boolean));
      if (rows.length) blocks.push({ kind: "table", page: null, rows });
    } else if (tag === "ul" || tag === "ol") {
      for (const li of el.childNodes.filter((n): n is HTMLElement => n.nodeType === NodeType.ELEMENT_NODE)) {
        const own = clean(
          li.childNodes
            .filter((n) => !(n.nodeType === NodeType.ELEMENT_NODE && /^(ul|ol)$/i.test((n as HTMLElement).tagName)))
            .map((n) => n.text)
            .join(" "),
        );
        if (own) blocks.push({ kind: "text", page: null, text: `• ${own}` });
        const nested = li.childNodes.filter(
          (n): n is HTMLElement => n.nodeType === NodeType.ELEMENT_NODE && /^(ul|ol)$/i.test((n as HTMLElement).tagName),
        );
        for (const n of nested) walk(parse(`<div>${n.outerHTML}</div>`).firstChild as HTMLElement, blocks);
      }
    } else if (tag === "p" || tag === "li" || tag === "blockquote" || tag === "pre") {
      const t = clean(el.text);
      if (t) blocks.push({ kind: "text", page: null, text: t });
    } else {
      walk(el, blocks);
    }
  }
}
