/**
 * Provider request options — shared by Agent and LLMClient.
 *
 * Centralises two things that must stay in sync across both call sites:
 *
 *  1. **Provider instance name.** The AI SDK keys `providerOptions` by the
 *     provider instance name.  Gemini-compatible endpoints need the name
 *     `google` so that `providerOptions.google.thoughtSignature` survives
 *     tool-call round-trips; everything else uses `openaiCompatible`.
 *
 *  2. **Thinking-mode request fields.** DeepSeek exposes reasoning through
 *     the OpenAI-compatible surface:
 *
 *         { "thinking": { "type": "enabled" | "disabled" },
 *           "reasoning_effort": "low" | "high" | "max" }
 *
 *     `thinking.type` is DeepSeek-specific (passed through verbatim by the
 *     openai-compatible provider), while `reasoningEffort` is a first-class
 *     SDK option that is serialised to `reasoning_effort`.
 *
 *     DeepSeek enables thinking by default, so turning it OFF requires an
 *     explicit `{"type": "disabled"}` — omitting the field is not enough.
 *
 * Anything other than DeepSeek gets no `thinking` field at all: unknown
 * request fields make strict OpenAI endpoints return 400.
 *
 * Reasoning round-trip: with `tools` present, DeepSeek requires historical
 * `reasoning_content` to be sent back on every follow-up request or the API
 * responds 400.  That path needs no special handling here — AI SDK's
 * `convertToModelMessages` keeps `reasoning` parts, and
 * `@ai-sdk/openai-compatible` re-serialises them into
 * `message.reasoning_content` (see its `convertToOpenAIChatMessages`).
 * The only requirement is persisting reasoning parts, i.e.
 * `toUIMessageStream({ sendReasoning: true })`.
 *
 * @see https://api-docs.deepseek.com/zh-cn/guides/thinking_mode
 */
import type { BrowserSettings } from '../utils/settings/index.js';
import type { ThinkingEffort } from '../utils/thinking.js';

export type { ThinkingEffort };
export { THINKING_EFFORTS, normalizeThinkingEffort } from '../utils/thinking.js';

// ── Provider identity ───────────────────────────────────────

/**
 * Resolve the provider instance name used for both `createOpenAICompatible`
 * and the `providerOptions` key.
 */
export function resolveProviderName(settings: BrowserSettings): 'google' | 'openaiCompatible' {
  const model = (settings.modelName || '').toLowerCase();
  const url = (settings.apiUrl || '').toLowerCase();
  if (
    model.includes('gemini')
    || url.includes('generativelanguage.googleapis.com')
    || url.includes('aiplatform.googleapis.com')
    || url.includes('googleapis.com')
    || url.includes('vertex')
  ) {
    return 'google';
  }
  return 'openaiCompatible';
}

/**
 * Whether the configured endpoint is DeepSeek.
 *
 * Matched on model name OR base URL so that both the official endpoint and
 * a passthrough relay (which usually keeps `deepseek-*` model names) work.
 */
export function isDeepSeek(settings: BrowserSettings): boolean {
  const model = (settings.modelName || '').toLowerCase();
  const url = (settings.apiUrl || '').toLowerCase();
  return model.includes('deepseek') || url.includes('deepseek');
}

// ── Thinking provider options ───────────────────────────────

/**
 * Build the `providerOptions` payload for a text/tool generation call.
 *
 * Returns `undefined` when nothing should be sent, so callers can pass the
 * result straight through (`providerOptions: undefined` is a no-op).
 */
export function buildThinkingProviderOptions(
  settings: BrowserSettings,
  effort: ThinkingEffort,
): Record<string, Record<string, unknown>> | undefined {
  const providerName = resolveProviderName(settings);
  const fields: Record<string, unknown> = {};

  if (isDeepSeek(settings)) {
    // DeepSeek defaults to thinking ON — disabling needs to be explicit.
    fields.thinking = { type: effort === 'off' ? 'disabled' : 'enabled' };
    if (effort !== 'off') fields.reasoningEffort = effort;
  } else if (effort !== 'off') {
    // Standard OpenAI field. Only sent when the user explicitly opted in,
    // because non-reasoning models (gpt-4o & friends) reject it with 400.
    fields.reasoningEffort = effort;
  }

  if (Object.keys(fields).length === 0) return undefined;
  return { [providerName]: fields };
}
