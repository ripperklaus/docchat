import { config } from "../config.js";
import { AIError, type AIProvider, type ChatMessage } from "./provider.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Minimal client for any OpenAI-compatible API (OpenAI, Azure-compatible proxies, Ollama, vLLM...). */
export class OpenAIProvider implements AIProvider {
  readonly name = "openai";

  private async post<T>(path: string, body: unknown): Promise<T> {
    if (!config.ai.apiKey) throw new AIError("OPENAI_API_KEY is not configured on the server");
    let lastErr: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const res = await fetch(`${config.ai.baseUrl}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${config.ai.apiKey}` },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(90_000),
        });
        if (res.ok) return (await res.json()) as T;
        const text = (await res.text()).slice(0, 500);
        const retryable = res.status === 429 || res.status >= 500;
        lastErr = new AIError(`AI provider error ${res.status}: ${text}`, retryable);
        if (!retryable) throw lastErr;
      } catch (err) {
        if (err instanceof AIError && !err.retryable) throw err;
        lastErr = err;
      }
      await sleep(500 * 2 ** attempt + Math.random() * 250);
    }
    throw lastErr instanceof Error ? lastErr : new AIError("AI provider request failed");
  }

  async embed(texts: string[]): Promise<number[][]> {
    const out: number[][] = [];
    const batchSize = 96;
    for (let i = 0; i < texts.length; i += batchSize) {
      const batch = texts.slice(i, i + batchSize);
      const body: Record<string, unknown> = { model: config.ai.embeddingModel, input: batch };
      // text-embedding-3-* support shortening; other models must natively match EMBEDDING_DIMS.
      if (config.ai.embeddingModel.startsWith("text-embedding-3")) body.dimensions = config.ai.embeddingDims;
      const res = await this.post<{ data: { index: number; embedding: number[] }[] }>("/embeddings", body);
      const sorted = [...res.data].sort((a, b) => a.index - b.index);
      for (const d of sorted) {
        if (d.embedding.length !== config.ai.embeddingDims) {
          throw new AIError(
            `Embedding has ${d.embedding.length} dims but EMBEDDING_DIMS=${config.ai.embeddingDims}`,
          );
        }
        out.push(normalise(d.embedding));
      }
    }
    return out;
  }

  async complete(messages: ChatMessage[], opts: { json?: boolean; maxTokens?: number } = {}): Promise<string> {
    const res = await this.post<{ choices: { message: { content: string | null } }[] }>("/chat/completions", {
      model: config.ai.chatModel,
      messages,
      temperature: 0,
      max_tokens: opts.maxTokens ?? 1200,
      ...(opts.json ? { response_format: { type: "json_object" } } : {}),
    });
    return res.choices[0]?.message.content ?? "";
  }
}

export function normalise(v: number[]): number[] {
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}
