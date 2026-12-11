import { config } from "../config.js";
import { MockProvider } from "./mock.js";
import { OpenAIProvider } from "./openai.js";
import type { AIProvider } from "./provider.js";

let provider: AIProvider | null = null;

export function ai(): AIProvider {
  if (!provider) provider = config.ai.provider === "mock" ? new MockProvider() : new OpenAIProvider();
  return provider;
}

/** Test hook. */
export function setProvider(p: AIProvider | null): void {
  provider = p;
}
