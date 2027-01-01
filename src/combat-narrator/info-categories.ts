/**
 * Combat info categories — fine-grained toggles controlling which groups of
 * game state are serialized into the combat narration prompt.
 *
 * Each category maps to one logical block of the state snapshot.  The user
 * can enable/disable categories in the DOLI options tab; disabled categories
 * are replaced by a short `(disabled)` marker in the rendered prompt so the
 * LLM knows the information was intentionally withheld instead of missing.
 *
 * This module is dependency-free so it can be imported from settings,
 * rendering and UI layers without creating cycles.
 */

/** Canonical category id list (also defines the display order in settings). */
export const COMBAT_INFO_CATEGORY_IDS = [
  'world',
  'playerStatus',
  'playerAnatomy',
  'playerCycle',
  'playerBody',
  'bodyLiquids',
  'clothing',
  'npcStatus',
  'npcBody',
  'npcRelationship',
  'combatState',
  'climaxStatus',
  'playerIntent',
  'events',
  'stats',
] as const;

export type CombatInfoCategoryId = typeof COMBAT_INFO_CATEGORY_IDS[number];

/** Full toggle map: every category has an explicit boolean value. */
export type CombatInfoToggles = Record<CombatInfoCategoryId, boolean>;

/** Default toggles — every category enabled (full-fidelity prompt). */
export const DEFAULT_COMBAT_INFO_TOGGLES: Readonly<CombatInfoToggles> = {
  world: true,
  playerStatus: true,
  playerAnatomy: true,
  playerCycle: true,
  playerBody: true,
  bodyLiquids: true,
  clothing: true,
  npcStatus: true,
  npcBody: true,
  npcRelationship: true,
  combatState: true,
  climaxStatus: true,
  playerIntent: true,
  events: true,
  stats: true,
};

/**
 * Normalize an arbitrary persisted toggle value into a complete toggle map.
 *
 * - Missing / non-object input → all defaults.
 * - Unknown keys are dropped.
 * - Missing keys fall back to the default (enabled) instead of `undefined`,
 *   which keeps old saves compatible when new categories are added later.
 */
export function normalizeCombatInfoToggles(raw: unknown): CombatInfoToggles {
  const result: CombatInfoToggles = { ...DEFAULT_COMBAT_INFO_TOGGLES };
  if (!raw || typeof raw !== 'object') return result;

  const record = raw as Record<string, unknown>;
  for (const id of COMBAT_INFO_CATEGORY_IDS) {
    const value = record[id];
    if (typeof value === 'boolean') {
      result[id] = value;
    }
  }
  return result;
}

/**
 * Whether a category is enabled for prompt rendering.
 *
 * `toggles` may be partial or missing (e.g. older callers / debug helpers);
 * missing entries default to enabled.
 */
export function isCombatInfoEnabled(
  toggles: Partial<CombatInfoToggles> | null | undefined,
  id: CombatInfoCategoryId,
): boolean {
  if (!toggles) return true;
  const value = toggles[id];
  return typeof value === 'boolean' ? value : true;
}