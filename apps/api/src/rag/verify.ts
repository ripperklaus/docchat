import { contentWords, hasNegation, negatedTerms, numbersIn } from "./text.js";

/**
 * "A wrong answer is worse than no answer."
 *
 * The model writes a plain answer in which every sentence cites a numbered source, like "... [2]".
 * That format is easy even for small local models. The model does not get the last word, though:
 * every sentence is checked here against the passage it cites, and the quote shown to the user is
 * picked by this code from the real document text, never typed by the model.
 *
 * A sentence is kept only if, within one short span (1-3 consecutive sentences/lines) of its cited source:
 *   1. every number in the sentence appears (no "$99" for "$79", no "30 days" for "60 days");
 *   2. at least half of its meaningful words appear (it's about what that passage says);
 *   3. negation agrees: the sentence can't add a "not", or drop one that negates something it talks about.
 * Answers that summarise a whole passage in one sentence ("you must submit A, B, C and D") are checked against
 * the whole cited passage instead, with a higher bar (60% of key words) and the same number and negation rules.
 * Sentences that fail are removed and counted. If none survive, the answer is withheld.
 */

export const NOT_FOUND_TOKEN = "NOT_FOUND";

export interface SourceForVerification {
  content: string;
  heading?: string | null;
}

export interface VerifiedCitation {
  n: number; // display number, 1-based, in order of first use
  sourceIndex: number; // 0-based index into the sources given to the model
  quote: string; // verbatim text from the source that supports the sentence(s)
}

export type VerifiedAnswer =
  | { kind: "answer"; text: string; citations: VerifiedCitation[]; droppedSentences: number }
  | { kind: "not_found"; reason: "model_declined" | "unverified" | "invalid_output" };

const MARKER = /\[(\d+(?:\s*,\s*\d+)*)\]/g;
const MIN_COVERAGE = 0.5;
const WHOLE_PASSAGE_COVERAGE = 0.6;

/** Tidies citation styles small models use: "[Source 2]", "[1, 3]", "【1】", "(source 1)". */
export function normaliseMarkers(text: string): string {
  return text
    .replace(/【\s*(\d+)\s*】/g, "[$1]")
    .replace(/\[\s*(?:source|src|doc|excerpt)s?\s*#?\s*(\d+(?:\s*,\s*\d+)*)\s*\]/gi, "[$1]")
    .replace(/\(\s*(?:source|excerpt)s?\s*#?\s*(\d+(?:\s*,\s*\d+)*)\s*\)/gi, "[$1]");
}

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

/** Splits a source passage into small units (lines, bullets, sentences) for span matching. */
function sourceUnits(content: string): string[] {
  return content
    .split(/\n+|(?<=[.!?])\s+(?=[A-Z0-9("'])|\s+(?=[●•▪]\s)/)
    .map((u) => u.trim())
    .filter((u) => u.replace(/[^\p{L}\p{N}]/gu, "").length > 2);
}

/**
 * Finds the best supporting span for `claim` in `source`.
 * Returns the verbatim span when the claim is grounded in it, otherwise null.
 */
export function groundClaim(claim: string, source: SourceForVerification): string | null {
  const text = claim.replace(MARKER, " ").replace(/^\s*(?:[-*•●]|\d+[.)])\s+/, "").trim();
  const words = [...new Set(contentWords(text))];
  const nums = numbersIn(text);
  if (words.length === 0) return null;
  const negated = hasNegation(text);
  const claimNegated = negatedTerms(text);

  const units = sourceUnits(source.content);
  const headingWords = new Set(contentWords(source.heading ?? ""));
  // Table rows are matched one row at a time (with the header row for context), so a claim can never borrow
  // a figure from a neighbouring row. Prose is matched in spans of 1-3 consecutive sentences/lines.
  const isRow = (u: string) => u.startsWith("|");
  const header = units.find(isRow) ?? null;
  const spans: { span: string; context: string }[] = [];
  for (let i = 0; i < units.length; i++) {
    if (isRow(units[i])) {
      spans.push({ span: units[i], context: header && header !== units[i] ? `${header} ${units[i]}` : units[i] });
      continue;
    }
    for (let len = 1; len <= 3 && i + len <= units.length; len++) {
      const slice = units.slice(i, i + len);
      if (slice.some(isRow)) break;
      spans.push({ span: slice.join(" "), context: slice.join(" ") });
    }
  }
  const negationOk = (context: string) => {
    // Can't add a "not": whatever the claim negates must be negated in the source too.
    if (negated) {
      const sourceNegated = new Set(negatedTerms(context));
      return claimNegated.some((t) => sourceNegated.has(t));
    }
    const claimWords = new Set(words);
    return !negatedTerms(context).some((t) => claimWords.has(t)); // can't drop a "not" about what it claims
  };
  type Best = { span: string; coverage: number };
  let best = null as Best | null;
  const consider = (span: string, context: string, minCoverage: number) => {
    const spanNums = new Set(numbersIn(context));
    if (!nums.every((n) => spanNums.has(n))) return;
    if (!negationOk(context)) return;
    const spanWords = new Set(contentWords(context));
    const hits = words.filter((w) => spanWords.has(w) || headingWords.has(w)).length;
    const coverage = hits / words.length;
    if (coverage < minCoverage) return;
    // Highest coverage wins; on a tie, the shorter (tighter) span.
    if (!best || coverage > best.coverage + 1e-9 || (Math.abs(coverage - best.coverage) < 1e-9 && span.length < best.span.length)) {
      best = { span, coverage };
    }
  };
  for (const { span, context } of spans) consider(span, context, MIN_COVERAGE);
  // Summary sentences spread over a whole passage (never for tables: that would mix rows).
  if (!best && !units.some(isRow) && units.length > 3) {
    const whole = units.join(" ");
    // Show the unit that shares the most words with the claim as the quote.
    const score = (u: string) => {
      const uw = new Set(contentWords(u));
      return words.filter((w) => uw.has(w)).length;
    };
    const quoteUnit = units.reduce((a, b) => (score(b) > score(a) ? b : a));
    consider(quoteUnit, whole, WHOLE_PASSAGE_COVERAGE);
  }
  const found = best as Best | null;
  if (!found) return null;
  return found.span.length > 400 ? `${found.span.slice(0, 400).replace(/\s+\S*$/, "")}…` : found.span;
}

export function verifyAnswer(raw: string | null, sources: SourceForVerification[]): VerifiedAnswer {
  const text = normaliseMarkers((raw ?? "").trim());
  if (!text) return { kind: "not_found", reason: "invalid_output" };
  if (text.toUpperCase().startsWith(NOT_FOUND_TOKEN)) return { kind: "not_found", reason: "model_declined" };

  const display = new Map<number, number>();
  const quotes = new Map<number, string>();
  const kept: string[] = [];
  let dropped = 0;

  for (const sentence of splitSentences(text)) {
    if (sentence.toUpperCase().includes(NOT_FOUND_TOKEN)) continue;
    const cited = [...sentence.matchAll(MARKER)].flatMap((m) => m[1].split(",").map((x) => Number(x.trim())));
    if (cited.length === 0) {
      // Lead-ins like "You need to submit:" carry no factual claim.
      if (/:\s*$/.test(sentence) && sentence.length < 120) kept.push(sentence);
      else dropped++;
      continue;
    }
    const supported = new Map<number, string>();
    for (const n of new Set(cited)) {
      const src = sources[n - 1];
      const span = src ? groundClaim(sentence, src) : null;
      if (span) supported.set(n, span);
    }
    if (supported.size === 0) {
      dropped++;
      continue;
    }
    for (const [n, span] of supported) if (!quotes.has(n)) quotes.set(n, span);
    const rewritten = sentence.replace(MARKER, (_, list: string) => {
      const nums = [...new Set(list.split(",").map((x) => Number(x.trim())))]
        .filter((n) => supported.has(n))
        .map((n) => {
          if (!display.has(n)) display.set(n, display.size + 1);
          return display.get(n)!;
        });
      return nums.length ? nums.map((n) => `[${n}]`).join("") : "";
    });
    kept.push(rewritten.replace(/\s+([.,;])/g, "$1").trim());
  }

  if (!kept.some((s) => /\[\d+\]/.test(s))) return { kind: "not_found", reason: "unverified" };
  // Drop a trailing lead-in that lost its list.
  while (kept.length && /:\s*$/.test(kept[kept.length - 1])) kept.pop();

  const citations: VerifiedCitation[] = [...display.entries()]
    .sort((a, b) => a[1] - b[1])
    .map(([source, n]) => ({ n, sourceIndex: source - 1, quote: quotes.get(source)! }));
  const out = kept.reduce((acc, sentence, i) => {
    if (i === 0) return sentence;
    const newLine = /^([-*•]|\d+[.)])\s/.test(sentence) || /:$/.test(kept[i - 1]);
    return acc + (newLine ? "\n" : " ") + sentence;
  }, "");
  return { kind: "answer", text: out, citations, droppedSentences: dropped };
}
