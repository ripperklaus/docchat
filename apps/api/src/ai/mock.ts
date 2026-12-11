import crypto from "node:crypto";
import { config } from "../config.js";
import { normalise } from "./openai.js";
import type { AIProvider, ChatMessage } from "./provider.js";

/**
 * Offline, deterministic provider used by the test-suite (and for trying the app without a key).
 * - Embeddings: feature-hashed bag of words + bigrams (lexical, not semantic).
 * - Answers: extractive. Picks the source sentence with the most question-word overlap and quotes it verbatim.
 * It is NOT a substitute for a real model; it exists so the whole pipeline can be exercised end to end.
 */
const STOP = new Set(
  "a an and are as at be by for from has have how i in is it its of on or that the this to was were what when where which who why will with does do did my me our your their there can could should would about into than then them these those any all".split(
    " ",
  ),
);

export function contentWords(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9][a-z0-9.%$-]*/g) ?? [])
    .map((w) => w.replace(/[.-]+$/, ""))
    .filter((w) => w && !STOP.has(w))
    .map(stem);
}

function stem(w: string): string {
  if (w.length > 4 && w.endsWith("ies")) return w.slice(0, -3) + "y";
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

function bucket(token: string, dims: number): [number, number] {
  const h = crypto.createHash("md5").update(token).digest();
  return [h.readUInt32LE(0) % dims, h[4] & 1 ? 1 : -1];
}

export class MockProvider implements AIProvider {
  readonly name = "mock";

  async embed(texts: string[]): Promise<number[][]> {
    const dims = config.ai.embeddingDims;
    return texts.map((t) => {
      const v = new Array<number>(dims).fill(0);
      const words = contentWords(t);
      words.forEach((w, i) => {
        const [idx, sign] = bucket(w, dims);
        v[idx] += sign;
        if (i > 0) {
          const [j, s2] = bucket(`${words[i - 1]} ${w}`, dims);
          v[j] += 0.5 * s2;
        }
      });
      if (words.length === 0) v[0] = 1;
      return normalise(v);
    });
  }

  async complete(messages: ChatMessage[]): Promise<string> {
    const system = messages.find((m) => m.role === "system")?.content ?? "";
    const user = messages.filter((m) => m.role === "user").at(-1)?.content ?? "";
    if (system.includes("TASK:REWRITE")) {
      const q = user.match(/Follow-up question:\s*([\s\S]*)$/)?.[1]?.trim() ?? user;
      return q;
    }
    // TASK:ANSWER
    const question = user.match(/<question>([\s\S]*?)<\/question>/)?.[1]?.trim() ?? "";
    const qWords = new Set(contentWords(question));
    const sources = [...user.matchAll(/<source id="(\d+)"[^>]*>\n?([\s\S]*?)\n?<\/source>/g)];
    let best: { id: number; sentence: string; score: number } | null = null;
    const overlap = (text: string) => {
      const words = new Set(contentWords(text));
      let n = 0;
      for (const w of qWords) if (words.has(w)) n++;
      return n;
    };
    for (const [, id, body] of sources) {
      const sentences = body
        .split(/\n+|(?<=[.!?])\s+(?=[A-Z0-9|])/)
        .map((s) => s.trim())
        .filter((s) => s.length > 3);
      const header = sentences.find((s) => s.startsWith("|"));
      for (const sentence of sentences) {
        // A table row is read together with its header row, but the row itself must match something.
        const isDataRow = sentence.startsWith("|") && header && sentence !== header;
        const own = overlap(sentence);
        const score = isDataRow && own > 0 ? own * 2 + overlap(header) : own;
        if (!best || score > best.score) best = { id: Number(id), sentence, score };
      }
    }
    const needed = Math.min(2, Math.max(1, qWords.size));
    if (!best || best.score < needed) {
      return JSON.stringify({ answerable: false, answer: "", citations: [] });
    }
    return JSON.stringify({
      answerable: true,
      answer: `${best.sentence} [${best.id}]`,
      citations: [{ source: best.id, quote: best.sentence }],
    });
  }
}
