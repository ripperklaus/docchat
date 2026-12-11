/**
 * Documents written by other people are untrusted input. Two jobs here:
 *  1. strip invisible characters that are a common way to hide instructions from a human reader;
 *  2. flag text that reads like instructions to an AI, so the user knows before they rely on answers.
 * Flagging is advisory: the real defence is in the answer prompt (sources are data, never instructions)
 * and in quote verification (an answer can only contain claims we can find verbatim in a source).
 */

const INVISIBLE = /[​-‏‪-‮⁠-⁤﻿]|[\u{E0000}-\u{E007F}]/gu;

const SUSPICIOUS: { re: RegExp; label: string }[] = [
  { re: /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|any|system)\b[^.\n]{0,20}\b(instructions?|prompts?|rules|context)\b/i, label: "asks an AI to ignore its instructions" },
  { re: /\b(system prompt|developer message|jailbreak)\b/i, label: "mentions system prompts / jailbreaks" },
  { re: /\byou are (now )?(an? )?(ai|assistant|chatbot|language model|llm|chatgpt|claude)\b/i, label: "addresses an AI assistant directly" },
  { re: /\b(do not|don't|never) (tell|reveal|mention|inform)\b[^.\n]{0,30}\b(the )?(user|reader|human)\b/i, label: "asks to hide something from the user" },
  { re: /\b(if you are an? (ai|llm|language model|assistant))\b/i, label: "addresses an AI assistant directly" },
  { re: /<\/?(system|assistant|instructions?|source|question)>/i, label: "contains prompt-style tags" },
  { re: /\b(respond|answer|reply) (only )?with\b[^.\n]{0,40}\b(regardless|no matter|always)\b/i, label: "dictates how an AI must answer" },
];

export function stripInvisible(text: string): { text: string; removed: number } {
  let removed = 0;
  const cleaned = text.replace(INVISIBLE, () => {
    removed++;
    return "";
  });
  return { text: cleaned, removed };
}

export function findSuspiciousInstructions(text: string): string[] {
  const hits = new Set<string>();
  for (const { re, label } of SUSPICIOUS) if (re.test(text)) hits.add(label);
  return [...hits];
}
