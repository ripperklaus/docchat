import crypto from "node:crypto";

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive integer`);
  return n;
}

const aiProvider = (process.env.AI_PROVIDER ?? "openai") as "openai" | "mock";
if (aiProvider !== "openai" && aiProvider !== "mock") {
  throw new Error(`AI_PROVIDER must be "openai" or "mock"`);
}

let jwtSecret = process.env.JWT_SECRET ?? "";
if (!jwtSecret) {
  jwtSecret = crypto.randomBytes(48).toString("hex");
  console.warn("[config] JWT_SECRET not set: generated an ephemeral one. Sessions reset when the API restarts.");
}

export const config = {
  port: int("PORT", 4000),
  databaseUrl: process.env.DATABASE_URL ?? "postgres://dev:dev@localhost:5432/docchat",
  jwtSecret,
  cookieSecure: process.env.COOKIE_SECURE === "true",
  /** Prints the raw model reply when an answer is withheld. Contains document text: local debugging only. */
  debugModelOutput: process.env.LOG_MODEL_OUTPUT === "true",
  ai: {
    provider: aiProvider,
    apiKey: process.env.OPENAI_API_KEY ?? "",
    baseUrl: (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/, ""),
    chatModel: process.env.CHAT_MODEL ?? "gpt-4o-mini",
    embeddingModel: process.env.EMBEDDING_MODEL ?? "text-embedding-3-small",
    embeddingDims: int("EMBEDDING_DIMS", 1536),
  },
  upload: {
    maxBytes: int("MAX_UPLOAD_MB", 25) * 1024 * 1024,
    maxPages: int("MAX_PDF_PAGES", 1000),
  },
  rag: {
    candidatesPerRetriever: 30,
    // How many retrieved passages go to the model. Small local models do better with fewer (e.g. 5).
    contextChunks: int("CONTEXT_CHUNKS", 8),
    // Below this cosine similarity AND with no keyword hit, we don't even ask the model.
    minSimilarity: Number(process.env.MIN_SIMILARITY ?? (aiProvider === "mock" ? 0.05 : 0.2)),
  },
} as const;

if (config.ai.provider === "openai" && !config.ai.apiKey) {
  console.warn("[config] OPENAI_API_KEY is empty: uploads and chat will fail until it is set (or use AI_PROVIDER=mock).");
}
