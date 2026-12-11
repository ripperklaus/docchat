/** Shared text helpers for retrieval, grounding checks and the offline mock. */

const STOP = new Set(
  "a an and are as at be by for from has have how i in is it its of on or that the this to was were what when where which who why will with does do did my me our your their there can could should would about into than then them these those any all also may must shall per each such been being so if us we you he she they his her via".split(
    " ",
  ),
);

export const NEGATIONS = new Set([
  "not", "no", "never", "none", "nor", "without", "except", "unless", "cannot", "can't", "won't", "don't",
  "doesn't", "isn't", "aren't", "neither", "prohibited", "forbidden",
]);

export function stem(w: string): string {
  if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith("ies")) return w.slice(0, -3) + "y";
  if (w.length > 4 && w.endsWith("ed") && !w.endsWith("eed")) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

/** Lower-cased, stemmed, stop-word-free words. Numbers are kept. */
export function contentWords(text: string): string[] {
  return (text.toLowerCase().replace(/[‘’]/g, "'").match(/[a-z0-9][a-z0-9.%$'-]*/g) ?? [])
    .map((w) => w.replace(/[.'-]+$/, ""))
    .filter((w) => w && !STOP.has(w))
    .map(stem);
}

/** Numbers as digit strings: "$1,200.50" → "1200.50", "15%" → "15". */
export function numbersIn(text: string): string[] {
  return (text.match(/\d+(?:[.,]\d+)*/g) ?? []).map((n) => n.replace(/,(?=\d{3}\b)/g, "").replace(/\.0+$/, ""));
}

export function hasNegation(text: string): boolean {
  return (text.toLowerCase().replace(/[‘’]/g, "'").match(/[a-z']+/g) ?? []).some((w) => NEGATIONS.has(w) || w.endsWith("n't"));
}

/** Words that are negated in the text: "shall not refund the deposit" → ["refund"]. Stemmed. */
export function negatedTerms(text: string): string[] {
  const raw = text.toLowerCase().replace(/[\u2018\u2019]/g, "'").match(/[a-z0-9'][a-z0-9'.%$-]*/g) ?? [];
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const w = raw[i];
    if (!(NEGATIONS.has(w) || w.endsWith("n't"))) continue;
    // The next two content words after the negation are what it negates.
    let taken = 0;
    for (let j = i + 1; j < raw.length && taken < 2; j++) {
      const cw = contentWords(raw[j]);
      if (cw.length) {
        out.push(cw[0]);
        taken++;
      }
    }
  }
  return out;
}
