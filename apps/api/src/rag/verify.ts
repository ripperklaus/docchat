import { z } from "zod";

/**
 * "A wrong answer is worse than no answer."
 * The model must back every sentence with a citation AND a verbatim quote from that source.
 * Here we check every quote against the actual chunk text, drop sentences whose citations don't
 * hold up, and fall back to "not found" when nothing survives. The model never gets the last word.
 */

export const modelAnswerSchema = z.object({
  answerable: z.boolean(),
  answer: z.string().default(""),
  citations: z
    .array(z.object({ source: z.coerce.number().int(), quote: z.string() }))
    .default([]),
  /** What the question asked that the sources don't cover. Shown as a plain note, never as a fact. */
  gaps: z.string().nullish(),
});
export type ModelAnswer = z.infer<typeof modelAnswerSchema>;

export function parseModelAnswer(raw: string): ModelAnswer | null {
  const candidates = [raw, raw.match(/\{[\s\S]*\}/)?.[0] ?? ""];
  for (const c of candidates) {
    try {
      const parsed = modelAnswerSchema.safeParse(JSON.parse(c));
      if (parsed.success) return parsed.data;
    } catch {
      /* try next */
    }
  }
  return null;
}

export function normalise(s: string): string {
  return s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[‘’‚′]/g, "'")
    .replace(/[“”„″]/g, '"')
    .replace(/[‐-―−]/g, "-")
    .replace(/[|•▪●]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const tokens = (s: string) => s.match(/[\p{L}\p{N}][\p{L}\p{N}.,%$'/-]*/gu)?.map((t) => t.replace(/[.,]+$/, "")) ?? [];

/** True if `quote` really appears in `source` (whitespace/case/typography-insensitive). */
export function verifyQuote(quote: string, source: string): boolean {
  const q = normalise(quote).replace(/^["']|["']$/g, "");
  const s = normalise(source);
  if (q.replace(/[^\p{L}\p{N}]/gu, "").length < 3) return false;
  if (s.includes(q)) return true;

  // Elided quotes: "the tenant shall ... within 30 days" → each part must appear, in order.
  const parts = q.split(/\s*(?:\.\.\.|…|\[\.\.\.\])\s*/).filter((p) => p.length > 0);
  if (parts.length > 1 && parts.every((p) => tokens(p).length >= 2)) {
    let from = 0;
    let ok = true;
    for (const p of parts) {
      const at = s.indexOf(p, from);
      if (at < 0) {
        ok = false;
        break;
      }
      from = at + p.length;
    }
    if (ok) return true;
  }

  // Near-verbatim (punctuation/hyphenation drift from PDF extraction): >= 90% of the quote's tokens,
  // in order, inside a window barely longer than the quote. Only for longer quotes.
  const qt = tokens(q);
  if (qt.length < 6) return false;
  const st = tokens(s);
  const win = Math.ceil(qt.length * 1.25);
  for (let start = 0; start < st.length; start++) {
    if (st[start] !== qt[0] && st[start] !== qt[1]) continue;
    const window = st.slice(start, start + win);
    if (lcs(qt, window) >= Math.ceil(qt.length * 0.9)) return true;
  }
  return false;
}

function lcs(a: string[], b: string[]): number {
  const dp = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let prev = 0;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev + 1 : Math.max(dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[b.length];
}

export interface SourceForVerification {
  content: string;
}

export interface VerifiedCitation {
  n: number; // display number, 1-based, in order of first use
  sourceIndex: number; // 0-based index into the sources given to the model
  quote: string;
}

export type VerifiedAnswer =
  | { kind: "answer"; text: string; citations: VerifiedCitation[]; droppedSentences: number }
  | { kind: "not_found"; reason: "model_declined" | "unverified" | "invalid_output" };

const MARKER = /\[(\d+(?:\s*,\s*\d+)*)\]/g;

export function splitSentences(text: string): string[] {
  const out: string[] = [];
  for (const para of text.split(/\n+/)) {
    const parts = para.split(/(?<=[.!?]|\])\s+(?=[A-Z0-9("'*•-])/);
    for (const p of parts) {
      const t = p.trim();
      if (!t) continue;
      // A dangling "[2]." belongs to the sentence before it.
      if (/^(\[\d+(?:\s*,\s*\d+)*\]\s*)+[.]?$/.test(t) && out.length) out[out.length - 1] += ` ${t}`;
      else out.push(t);
    }
  }
  return out;
}

export function verifyAnswer(model: ModelAnswer | null, sources: SourceForVerification[]): VerifiedAnswer {
  if (!model) return { kind: "not_found", reason: "invalid_output" };
  if (!model.answerable || !model.answer.trim()) return { kind: "not_found", reason: "model_declined" };

  // 1. Which sources have at least one quote that really appears in them?
  const verifiedQuote = new Map<number, string>(); // 1-based source id → first verified quote
  for (const c of model.citations) {
    const src = sources[c.source - 1];
    if (!src || verifiedQuote.has(c.source)) continue;
    if (verifyQuote(c.quote, src.content)) verifiedQuote.set(c.source, c.quote.trim());
  }

  // 2. Keep only sentences whose citations are verified; renumber in order of appearance.
  const display = new Map<number, number>();
  const kept: string[] = [];
  let dropped = 0;
  for (const sentence of splitSentences(model.answer)) {
    const cited = [...sentence.matchAll(MARKER)].flatMap((m) => m[1].split(",").map((x) => Number(x.trim())));
    if (cited.length === 0) {
      // Lead-ins like "Here is what the policy says:" carry no factual claim.
      if (/:\s*$/.test(sentence) && sentence.length < 120) kept.push(sentence);
      else dropped++;
      continue;
    }
    const good = cited.filter((n) => verifiedQuote.has(n));
    if (good.length === 0) {
      dropped++;
      continue;
    }
    const rewritten = sentence.replace(MARKER, (_, list: string) => {
      const nums = list
        .split(",")
        .map((x) => Number(x.trim()))
        .filter((n) => verifiedQuote.has(n))
        .map((n) => {
          if (!display.has(n)) display.set(n, display.size + 1);
          return display.get(n)!;
        });
      return nums.length ? `[${[...new Set(nums)].join("][")}]` : "";
    });
    kept.push(rewritten.replace(/\s+([.,;])/g, "$1").trim());
  }

  const substantive = kept.filter((s) => /\[\d+\]/.test(s));
  if (display.size === 0 || substantive.length === 0) return { kind: "not_found", reason: "unverified" };

  const citations: VerifiedCitation[] = [...display.entries()]
    .sort((a, b) => a[1] - b[1])
    .map(([source, n]) => ({ n, sourceIndex: source - 1, quote: verifiedQuote.get(source)! }));
  const text = kept.reduce((acc, sentence, i) => {
    if (i === 0) return sentence;
    const newLine = /^([-*•]|\d+[.)])\s/.test(sentence) || /:$/.test(kept[i - 1]);
    return acc + (newLine ? "\n" : " ") + sentence;
  }, "");
  return { kind: "answer", text, citations, droppedSentences: dropped };
}
