/**
 * SaveConfigManager — manages save-bound configuration via SugarCube story variables.
 *
 * Single source of truth: `V.options.doli`.
 * Browser-only settings are handled separately by BrowserSettingsManager.
 */
import { Logger } from '../logger.js';
import { DEFAULT_MAX_STEPS } from '../constants.js';
import type { ThinkingEffort } from '../thinking.js';
import {
  DEFAULT_COMBAT_INFO_TOGGLES,
  normalizeCombatInfoToggles,
  type CombatInfoToggles,
} from '../../combat-narrator/info-categories.js';

const logger = new Logger('SaveConfig');

/** Combat narration generation mode. */
export type CombatGenerationMode = 'one_shot' | 'react';

/** Configuration that persists with the game save. */
export interface SaveConfig {
  // ── Assistant ──────────────────────────────────────────
  /** Whether the assistant floating window is enabled. */
  enableAssistant: boolean;
  /** Custom system prompt override (empty string = use built-in default). */
  systemPrompt: string;
  /** Maximum ReAct tool-call steps per agent run. */
  maxSteps: number;
  /** Sampling temperature for assistant replies (0–2). */
  assistantTemperature: number;
  /**
   * Thinking depth for assistant replies.
   *
   * `off` disables chain-of-thought; any other value requests it and is
   * surfaced in the chat panel as a collapsible reasoning block.
   * Ignored by providers without reasoning support.
   */
  assistantThinkingEffort: ThinkingEffort;

  // ── Combat Narrator ────────────────────────────────────
  /** Enable per-turn AI narration during combat (parallel display, does not replace original text). */
  enableCombatNarrator: boolean;
  /** Generation mode: one-shot prompt or ReAct with tools. */
  combatGenerationMode: CombatGenerationMode;
  /** System prompt override for the multi-turn combat narrator (empty string = use built-in default). */
  combatPromptTemplate: string;
  /** Sampling temperature for combat narration (0–2). */
  combatTemperature: number;
  /**
   * Thinking depth for combat narration.
   *
   * Defaults to `off`: narration is a prose rewrite, and reasoning adds
   * latency to every single combat turn.  Enabling it surfaces the chain of
   * thought in a collapsible block above the narration.
   *
   * Note that reasoning-capable models ignore `temperature` while thinking.
   */
  combatThinkingEffort: ThinkingEffort;
  /** Maximum output tokens for combat narration (64–65536). */
  combatMaxTokens: number;
  /** Number of recent user/assistant turns kept in the multi-turn chat history (0 = none). */
  combatHistoryWindowTurns: number;
  /** Number of passages immediately before combat to include in turn 0 context (0 = none). */
  combatPreCombatSteps: number;
  /** Whether to collect and inject current-turn original text into <original_passage_text>. */
  combatIncludeOriginalText: boolean;
  /** Whether to show the floating debug window recording raw LLM context & per-turn I/O. */
  combatDebugWindow: boolean;
  /** Post-processing regex pattern applied to LLM output before display (empty = disabled). Format: /pattern/flags */
  combatPostProcessPattern: string;
  /** Replacement string for post-processing regex ($1, $2 etc. supported). */
  combatPostProcessReplacement: string;
  /**
   * Per-category toggles controlling which state info groups are sent to the
   * LLM in the combat narration prompt.  Disabled categories are omitted.
   */
  combatInfoToggles: CombatInfoToggles;

  // ── Scene Narrator (general non-combat scene description) ──
  /** Enable per-passage AI scene description outside combat. */
  enableSceneNarrator: boolean;
  /** System prompt override for the scene narrator (empty string = built-in default). */
  scenePromptTemplate: string;
  /** Sampling temperature for scene description (0–2). */
  sceneTemperature: number;
  /** Thinking depth for scene description. */
  sceneThinkingEffort: ThinkingEffort;
  /** Maximum output tokens for scene description. */
  sceneMaxTokens: number;
  /** Number of recent scene turns kept in multi-turn history. */
  sceneHistoryWindowTurns: number;
  /** Number of preceding non-combat passages included in turn 0 context. */
  scenePrecedingSteps: number;
  /** Post-processing regex pattern applied to scene narration output. */
  scenePostProcessPattern: string;
  /** Replacement string for scene post-processing regex. */
  scenePostProcessReplacement: string;
}

const DEFAULTS: Readonly<SaveConfig> = {
  // Assistant
  enableAssistant: true,
  systemPrompt: '',
  maxSteps: DEFAULT_MAX_STEPS,
  assistantTemperature: 0.7,
  // Off by default: reasoning adds noticeable latency, and non-DeepSeek
  // providers may reject reasoning_effort on non-reasoning models.
  assistantThinkingEffort: 'off',
  // Combat Narrator
  enableCombatNarrator: false,
  combatGenerationMode: 'one_shot',
  combatPromptTemplate: '',
  combatTemperature: 0.8,
  combatThinkingEffort: 'off',
  combatMaxTokens: 4096,
  combatHistoryWindowTurns: 5,
  combatPreCombatSteps: 1,
  combatIncludeOriginalText: false,
  combatDebugWindow: false,
  combatPostProcessPattern: '',
  combatPostProcessReplacement: '',
  combatInfoToggles: { ...DEFAULT_COMBAT_INFO_TOGGLES },
  // Scene Narrator
  enableSceneNarrator: false,
  scenePromptTemplate: '',
  sceneTemperature: 0.8,
  sceneThinkingEffort: 'off',
  sceneMaxTokens: 4096,
  sceneHistoryWindowTurns: 5,
  scenePrecedingSteps: 2,
  scenePostProcessPattern: '',
  scenePostProcessReplacement: '',
};

export class SaveConfigManager {
  /**
   * Read the current save config, merging defaults for missing fields.
   * Safe when SugarCube state is not available.
   */
  get(): Readonly<SaveConfig> {
    const V = this.getVariables();
    return this.composeConfig(V?.options?.doli);
  }

  /** Update one or more fields in save config. */
  update(patch: Partial<SaveConfig>): SaveConfig {
    const next = this.composeConfig({ ...this.get(), ...patch });
    this.writeToSV(next);
    logger.info('Save config updated');
    return next;
  }

  /** Reset save config to defaults. */
  reset(): SaveConfig {
    const next = this.composeConfig();
    this.writeToSV(next);
    logger.info('Save config reset to defaults');
    return next;
  }

  /**
   * Completely remove mod config from the save variable.
   * Unlike `reset()` which writes defaults back, this deletes the key entirely.
   */
  purge(): void {
    const V = this.getVariables();
    if (!V) {
      logger.warn('SugarCube state not available — save config purge skipped');
      return;
    }
    if (V.options) {
      delete V.options.doli;
    }

    // Also clean the active history frame
    const state = (window as any).SugarCube?.State;
    const history = Array.isArray(state?.history) ? state.history : null;
    const activeIndex = typeof state?.activeIndex === 'number' ? state.activeIndex : -1;
    if (history && activeIndex >= 0 && activeIndex < history.length) {
      const frame = history[activeIndex];
      if (frame?.variables?.options) {
        delete frame.variables.options.doli;
      }
    }

    this.persistSessionState();
    logger.info('Save config purged (key deleted from save)');
  }

  /**
   * Ensure the save variable is initialized.
   * Call during `:storyready` so `V.options.doli` always exists.
   */
  ensureInit(): void {
    const V = this.getVariables();
    if (!V) return;
    const next = this.composeConfig(V.options?.doli);
    this.writeToSV(next);
  }

  /** Expose defaults for external consumers (e.g. settings UI renderer). */
  getDefaults(): Readonly<SaveConfig> {
    return { ...DEFAULTS };
  }

  // ── Private helpers ──────────────────────────────────────

  private composeConfig(raw?: Partial<SaveConfig>): SaveConfig {
    return {
      ...DEFAULTS,
      ...(raw ?? {}),
      // Deep-merge so saves created before a category existed get the default
      // (enabled) instead of an incomplete toggle map.
      combatInfoToggles: normalizeCombatInfoToggles(raw?.combatInfoToggles),
    };
  }

  private writeToSV(config: SaveConfig): void {
    const V = this.getVariables();
    if (!V) {
      logger.warn('SugarCube state not available — save config write skipped');
      return;
    }
    if (!V.options) V.options = {} as any;

    const next = this.composeConfig(config);
    V.options.doli = { ...next };

    // Keep the active history frame in sync so Save export/import sees
    // the same value even before a passage transition.
    this.syncActiveHistoryFrame(next);

    // Flush to SugarCube session so browser refresh keeps the latest value.
    this.persistSessionState();
  }

  private getVariables(): any {
    return (window as any).SugarCube?.State?.variables;
  }

  private syncActiveHistoryFrame(config: SaveConfig): void {
    const state = (window as any).SugarCube?.State;
    const history = Array.isArray(state?.history) ? state.history : null;
    const activeIndex = typeof state?.activeIndex === 'number' ? state.activeIndex : -1;

    if (!history || activeIndex < 0 || activeIndex >= history.length) {
      return;
    }

    const frame = history[activeIndex];
    if (!frame?.variables) return;

    if (!frame.variables.options) frame.variables.options = {};
    frame.variables.options.doli = { ...config };
  }

  private persistSessionState(): void {
    const sugarCube = (window as any).SugarCube;
    const state = sugarCube?.State;
    const session = sugarCube?.session;
    if (!state || !session) return;
    if (typeof state.marshalForSave !== 'function' || typeof session.set !== 'function') return;

    try {
      const sessionState = state.marshalForSave(undefined, false);
      if (!sessionState) return;
      if (typeof state.qc !== 'undefined') {
        sessionState.idx = state.qc;
      }
      session.set('state', sessionState);
    } catch (error) {
      logger.warn('Failed to persist SugarCube session state:', error);
    }
  }
}
