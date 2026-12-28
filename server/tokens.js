/**
 * Approximate token accounting for model prompts.
 *
 * No tokenizer is bundled. These estimates intentionally err on the high side:
 * ASCII is counted at roughly one token per 3.3 characters, CJK at slightly
 * more than one token per character, and every message/request adds overhead.
 */
export const CONTEXT_BUDGET_RATIO = 0.7;
export const CONTEXT_WINDOW_MIN = 1_024;
export const CONTEXT_WINDOW_MAX = 2_000_000;
export const CONTEXT_WINDOW_DEFAULT = 32_768;
export const CONTEXT_SAFETY_TOKENS = 256;
export const MIN_INPUT_BUDGET_TOKENS = 256;
export const REQUEST_OVERHEAD_TOKENS = 64;
export const COMPRESSION_KEEP_RATIO = 0.5;

function isCjkCodePoint(cp) {
  return (
    (cp >= 0x2e80 && cp <= 0x2fff) ||
    (cp >= 0x3000 && cp <= 0x30ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xffef) ||
    (cp >= 0x20000 && cp <= 0x2fa1f)
  );
}

/** Approximate token count for one string. */
export function estimateTokens(text) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  let ascii = 0;
  let cjk = 0;
  let other = 0;
  for (const ch of value) {
    const cp = ch.codePointAt(0);
    if (cp <= 0x7f) ascii += 1;
    else if (isCjkCodePoint(cp)) cjk += 1;
    else other += 1;
  }
  return Math.ceil(ascii * 0.3 + cjk * 1.1 + other * 0.9);
}

/** Pessimistic token cost for one transcript line as it appears in a prompt. */
export function estimateMessageTokens(content, name = '') {
  return estimateTokens(content) + estimateTokens(name) + 12;
}

/** Approximate token cost of alternating wire messages. */
export function estimateWireMessagesTokens(messages) {
  let total = 0;
  for (const message of messages) {
    total += estimateTokens(message.role) + estimateTokens(message.content) + 8;
  }
  return total;
}

/** Estimated total input size for a system prompt plus wire messages. */
export function estimatePromptTokens(system, messages) {
  return estimateTokens(system) + REQUEST_OVERHEAD_TOKENS + estimateWireMessagesTokens(messages);
}

/**
 * Input budget for one request: at most 70% of the model context window, and
 * always leaving room for the requested output plus a small safety margin.
 */
export function inputTokenBudget(contextWindow, outputTokens) {
  const window = Math.max(0, Number(contextWindow) || 0);
  const output = Math.max(0, Number(outputTokens) || 0);
  const seventyPercent = Math.floor(window * CONTEXT_BUDGET_RATIO);
  const headroom = window - output - CONTEXT_SAFETY_TOKENS;
  return Math.max(0, Math.min(seventyPercent, headroom));
}

export function promptTokenBudget(settings) {
  return inputTokenBudget(settings?.contextWindow, settings?.maxTokens);
}

export function summaryTokenLimit(settings) {
  return Math.min(1000, Math.max(256, Number(settings?.maxTokens) || 256));
}
