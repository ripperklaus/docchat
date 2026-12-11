export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface AIProvider {
  readonly name: string;
  /** Returns one L2-normalised vector per input, in order. */
  embed(texts: string[]): Promise<number[][]>;
  /** Returns the model's raw text. When `json` is true the model is asked for a single JSON object. */
  complete(messages: ChatMessage[], opts?: { json?: boolean; maxTokens?: number }): Promise<string>;
}

export class AIError extends Error {
  constructor(message: string, readonly retryable = false) {
    super(message);
  }
}
