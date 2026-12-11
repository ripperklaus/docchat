export type Block =
  | { kind: "heading"; page: number | null; text: string }
  | { kind: "text"; page: number | null; text: string }
  | { kind: "table"; page: number | null; rows: string[][] };

export interface ParsedDocument {
  pageCount: number | null;
  blocks: Block[];
  warnings: string[];
}

/** An error whose message is safe and useful to show the user. */
export class ParseError extends Error {}
