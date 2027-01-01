/**
 * Thinking-mode vocabulary shared by settings and runtime.
 *
 * Kept in `utils/` (rather than `runtime/`) so that `utils/settings` can
 * reference it without importing from `runtime/`, which would invert the
 * module dependency direction.
 */

/**
 * Thinking depth requested from the model.
 *
 * `off` disables chain-of-thought entirely — for DeepSeek this also
 * overrides its default-on thinking, which requires an explicit
 * `{"thinking": {"type": "disabled"}}` in the request body.
 */
export type ThinkingEffort = 'off' | 'low' | 'high' | 'max';

export const THINKING_EFFORTS: readonly ThinkingEffort[] = ['off', 'low', 'high', 'max'];

/** Narrow an arbitrary stored value to a valid `ThinkingEffort`. */
export function normalizeThinkingEffort(value: unknown): ThinkingEffort {
  return THINKING_EFFORTS.includes(value as ThinkingEffort)
    ? (value as ThinkingEffort)
    : 'off';
}
