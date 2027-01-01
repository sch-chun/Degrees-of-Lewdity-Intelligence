/**
 * CombatNarrator module — top-level entry for combat narration feature.
 *
 * Responsibilities:
 * - M3: Turn-level lifecycle orchestration (`:passagestart` / `:passageend`).
 * - M4: Narrative History management (combat_id, turn outputs, sliding window).
 * - M5: One Shot generation orchestration + parallel UI display.
 *
 * Reusable extraction logic remains in `runtime/combat/*`.
 * Prompt macro rendering lives in `./renderer.ts`.
 * UI block management lives in `./display.ts`.
 */
import { Logger } from '../utils/logger.js';
import { t } from '../utils/i18n/index.js';
import { collectStateSnapshot, EventExtractor, captureIntent } from '../runtime/combat/index.js';
import {
  advanceSessionLifecycle,
  createSessionLifecycleState,
} from '../runtime/narrative/session-lifecycle.js';
import type {
  EntityAnchorState,
  StateSnapshot,
  IntentSnapshot,
  TurnExtractionResult,
} from '../runtime/combat/index.js';
import type {
  SessionLifecyclePhase,
  SessionLifecycleState,
  SessionLifecycleTransition,
} from '../runtime/narrative/session-lifecycle.js';
import { renderPrompt, buildTurnUserMessage, DEFAULT_COMBAT_PROMPT_TEMPLATE } from './renderer.js';
import type { PromptRenderContext, NarrativeEntry, PreCombatContext, PreCombatStep } from './renderer.js';
import {
  insertNarrationBlock,
  renderNarrationSuccess,
  renderNarrationError,
  renderNarrationLoading,
  renderNarrationPaused,
  renderNarrationReasoningDone,
  NarrationStream,
} from './display.js';
import { CombatDebugStore } from './debug-log.js';
import type { CombatDebugRecord } from './debug-log.js';
import { CombatDebugWindow } from './debug-window.js';
import type { Runtime } from '../runtime/index.js';

// ── Passage text extraction & cleaning ────────────────────────────────

/** Default character limit for cleaned passage text. */
const DEFAULT_PASSAGE_TEXT_LIMIT = 500;

/**
 * Character limit for the closing ("finale") passage.
 *
 * The closing passage renders the full `<<ejaculation>>` text BEFORE the
 * short aftermath lines, so the default tail-500-char window would cut the
 * actual climax description off; keep a larger budget there.
 */
const FINALE_PASSAGE_TEXT_LIMIT = 1600;

/** HTML tags whose entire subtree is removed when extracting narrative text. */
const SKIP_TAGS = new Set([
  'A', 'BUTTON', 'SELECT', 'INPUT', 'TEXTAREA', 'LABEL',
]);

/** Maximum recent pre-combat passages kept in the rolling buffer. */
const MAX_PRECOMBAT_HISTORY_STEPS = 10;

/**
 * Element IDs whose entire subtree is removed when extracting narrative text.
 *
 * These cover two categories of non-narrative content rendered inside
 * `#passages .passage`:
 *
 * 1. **PassageFooter UI** — version display, export warning, settings
 *    overlay, achievement/debug panels.
 * 2. **Combat action UI** — the action-selection menu, combat settings
 *    toggle, and debug panels rendered by `<<generateActionsMan>>` /
 *    `<<printCombatMenu>>`.
 */
const SKIP_IDS = new Set([
  // PassageFooter
  'gameVersionDisplay',       // "0.5.8.9 -(ML-v2.101.1)"
  'gameVersionDisplay2',      // ".5.8.9"
  'exportWarning',            // "You haven't exported your save…"
  'customOverlayContainer',   // Settings / options overlay
  'feat',                     // Achievement display
  'debugOverlay',             // Debug overlay
  // Combat action UI
  'cbtToggleMenu',            // Combat menu toggle panel
  'listContainer',            // All body-part action lists
  'replaceAction',            // "Replace action" link container
  'combatDebug',              // Combat debug panel
]);

/**
 * Extract narrative-only text from a rendered passage DOM tree.
 *
 * Works by **cloning** the subtree and **removing** all known non-narrative
 * elements (interactive tags like `<a>/<button>`, and UI containers
 * identified by {@link SKIP_IDS}) before reading `textContent`.
 *
 * The clone-and-strip approach (vs. TreeWalker) handles sibling pollution
 * naturally — e.g. translation-mod elements injected between footer divs.
 *
 * @param root  A `DocumentFragment` or `Element` (not mutated).
 * @returns     Concatenated text of narrative-only nodes.
 */
function extractNarrativeText(root: DocumentFragment | Element): string {
  // Clone to avoid mutating the live DOM.
  const clone = root.cloneNode(true) as Element;

  // Remove known UI containers by ID (entire subtree removed).
  for (const id of SKIP_IDS) {
    clone.querySelector(`#${id}`)?.remove();
  }

  // Remove interactive elements by tag name.
  for (const tag of SKIP_TAGS) {
    clone.querySelectorAll(tag.toLowerCase()).forEach(el => el.remove());
  }

  return clone.textContent || '';
}

/**
 * Collapse whitespace, strip non-narrative residue, and truncate.
 *
 * Runs on the output of {@link extractNarrativeText} (which has already
 * removed interactive-element and UI-container text at the DOM level).
 * This post-processing catches text-level noise that DOM filtering misses:
 *
 * - Orphaned `|` separators (leftover from removed link groups).
 * - Game / ModLoader version patterns (e.g. `0.5.8.9`, `-(ML-v2.101.1)`).
 * - Trailing "Next" residue.
 *
 * @param raw       Pre-filtered text.
 * @param maxLen    Maximum character length to keep (default 500).
 * @returns         Cleaned, possibly truncated text.
 */
function trimPassageText(
  raw: string,
  maxLen: number = DEFAULT_PASSAGE_TEXT_LIMIT,
): string {
  let text = raw.replace(/\s+/g, ' ').trim();

  // Strip orphaned pipe separators (from removed link groups / section dividers).
  text = text.replace(/(\s*\|\s*)+/g, ' ').trim();

  // Strip game version patterns: "0.5.8.9", "-(ML-v2.101.1)", ".5.8.9"
  text = text.replace(/\d+\.\d+\.\d+\.\d+/g, '').trim();
  text = text.replace(/-\(ML-v[\d.]+\)/g, '').trim();

  // Strip trailing "Next".
  text = text.replace(/\s*Next\s*$/, '').trim();

  if (text.length > maxLen) {
    text = '…' + text.slice(text.length - maxLen);
  }
  return text;
}
import type { SaveConfig } from '../utils/settings/save.js';
import type { ChatMessage, LLMGenerateOptions } from '../runtime/llm.js';
import { classifyError } from '../runtime/llm.js';

/** localStorage key for persisting the auto-generate preference across combat sessions. */
const LS_KEY_AUTO_GENERATE = 'doli-combat-auto-generate';

const logger = new Logger('CombatNarrator');

type NarrationPersistenceMode = 'record' | 'ephemeral';

export class CombatNarrator {
  /** Reference to the shared Runtime (LLM client, settings). */
  private _runtime: Runtime;

  /** Entity Anchor state — tracks NPC display-name continuity across turns. */
  private _anchorState: EntityAnchorState = {
    initialNames: new Map(),
    prevNames: new Map(),
    hintedSwitches: new Set(),
  };

  /** Mod-tracked turn counter (DoL has none built-in). */
  private _turnIndex = 0;
  /**
   * Turn index assigned to each SugarCube history moment.
   *
   * DoL's history navigation (cheat overlay "Backward" / "Forward", clicking
   * a past moment) re-enters a passage through `Engine.goTo`, which re-fires
   * `:passageend` for a passage that was already narrated.  A plain `+= 1`
   * counter therefore hands the replayed passage a brand-new turn number, so
   * the same fight reads T1 → T2 → T3 → T4 after two rewinds.
   *
   * Keying the counter on the moment **object** makes a passage keep its
   * original number no matter how many times it is revisited, and makes
   * redo land on the same number again.
   */
  private _turnByMoment = new WeakMap<object, number>();
  /** Next index to hand out for a moment that has not been seen before. */
  private _nextTurnIndex = 0;
  /** History index occupied by each assigned turn (used to detect branching). */
  private _indexByTurn = new Map<number, number>();
  /** Highest history index seen this session — branch detection guard. */
  private _maxActiveIndex = -1;
  /** Tracks active -> cooldown -> inactive combat session transitions. */
  private _lifecycleState: SessionLifecycleState = createSessionLifecycleState();
  /** Event extractor for mechanism event extraction (§3.3). */
  private _eventExtractor = new EventExtractor();
  /** Intent latched at `:passagestart` for current turn extraction. */
  private _pendingIntent: IntentSnapshot | null = null;
  /** Latest completed turn extraction (produced at `:passageend`). */
  private _latestTurnExtraction: TurnExtractionResult | null = null;
  /**
   * Extraction result per turn index.
   *
   * Rewinding replays a passage, and the extractor diffs against the previous
   * snapshot — which after a rewind is the *abandoned* future.  Reusing the
   * original extraction keeps the prompt's state/events/delta identical to
   * what that turn really produced.
   */
  private _extractionByTurn = new Map<number, TurnExtractionResult>();
  /** Whether lifecycle hooks are already bound. */
  private _hooksBound = false;
  /** AbortController for the in-flight LLM generation (if any). */
  private _generationAbort: AbortController | null = null;
  /** Per-session flag: when false, skip generation for subsequent turns. */
  private _sessionAutoGenerate = true;

  // ── Debug window (raw contexts & per-turn I/O) ─────────────

  /** In-memory debug records populated while the debug window is enabled. */
  private readonly _debugStore = new CombatDebugStore();
  /** Floating debug window controller (mounted only while enabled). */
  private _debugWindow: CombatDebugWindow | null = null;

  // ── Narrative History (§3.2 / M4) ──────────────────────────

  /** Unique identifier for the current combat session. */
  private _combatId = '';
  /** Ordered list of AI narrative outputs for the current combat (one per successful turn). */
  private _narrativeOutputs: NarrativeEntry[] = [];
  /** Pre-combat context captured once at combat session start. */
  private _preCombatContext: PreCombatContext | null = null;
  /** Rolling buffer of recent non-combat passages (oldest → newest). */
  private _recentNonCombatSteps: PreCombatStep[] = [];

  // ── Outgoing passage stash (captured at :passagestart via DOM) ─────
  /** Passage name of the outgoing passage (stashed before new passage renders). */
  private _lastOutgoingPassageName = '';
  /** Rendered text of the outgoing passage (stashed before new passage renders). */
  private _lastOutgoingText = '';

  constructor(runtime: Runtime) {
    this._runtime = runtime;
  }

  // ── Public API — Narrative History ──────────────────────────

  /** Current combat session identifier (empty when not in combat). */
  get combatId(): string { return this._combatId; }

  /** Current mod-tracked turn index. */
  get currentTurnIndex(): number { return this._turnIndex; }

  /** Debug record store (raw request contexts & per-turn outputs). */
  get debugStore(): CombatDebugStore { return this._debugStore; }
  /** Current combat lifecycle phase (used by scene narrator to avoid overlap). */
  get lifecyclePhase(): SessionLifecyclePhase { return this._lifecycleState.phase; }

  /**
   * Record a successful AI narrative output for the given turn.
   * Called by M5 after generation succeeds and the text is rendered.
   *
   * `userMessage` is the rendered per-turn `user` message the narration
   * responded to; it is stored so multi-turn history can replay exact
   * `user` / `assistant` pairs.
   */
  addNarrativeOutput(turnIndex: number, text: string, userMessage?: string): void {
    this._narrativeOutputs.push({ turnIndex, text, userMessage });
    logger.debug(
      `Output added (turn=${turnIndex}, total=${this._narrativeOutputs.length})`,
    );
  }

  /**
   * Replace the most recent AI narrative output (used by regeneration).
   * If no outputs exist yet, falls back to appending.
   */
  replaceLastNarrativeOutput(turnIndex: number, text: string, userMessage?: string): void {
    if (this._narrativeOutputs.length > 0) {
      this._narrativeOutputs[this._narrativeOutputs.length - 1] = { turnIndex, text, userMessage };
      logger.debug(`Output replaced (turn=${turnIndex})`);
    } else {
      this.addNarrativeOutput(turnIndex, text, userMessage);
    }
  }

  /**
   * Replace the recorded output for a specific turn, appending when absent.
   *
   * Regeneration after a rewind targets a turn that is not necessarily the
   * last recorded one, so "replace the last" would clobber an unrelated turn
   * or leave two records for the same turn.
   */
  replaceNarrativeOutput(turnIndex: number, text: string, userMessage?: string): void {
    const index = this._narrativeOutputs.findIndex(
      (entry) => entry.turnIndex === turnIndex,
    );
    if (index === -1) {
      this.addNarrativeOutput(turnIndex, text, userMessage);
      return;
    }
    this._narrativeOutputs[index] = { turnIndex, text, userMessage };
    logger.debug(`Output replaced in place (turn=${turnIndex})`);
  }

  /**
   * Get the most recent K AI outputs for `{{PreviousNarration}}` and for the
   * multi-turn chat history (K = number of recent user/assistant pairs).
   * Returns at most `windowK` entries (fewer if not enough history).
   *
   * `upToTurnIndex` excludes entries from turns that lie *ahead* of the
   * current one.  After a rewind those entries belong to an abandoned
   * timeline; feeding them back as "previous narration" would leak future
   * events into the prompt.
   */
  getPreviousOutputs(windowK: number, upToTurnIndex?: number): NarrativeEntry[] {
    if (windowK <= 0) return [];
    const pool = typeof upToTurnIndex === 'number'
      ? this._narrativeOutputs.filter((entry) => entry.turnIndex < upToTurnIndex)
      : this._narrativeOutputs;
    return pool.slice(-windowK);
  }

  // ── Lifecycle ──────────────────────────────────────────────

  /**
   * Attach lifecycle hooks once.
   * Called during `:storyready`.
   */
  attach(): void {
    this._ensureHooksBound();
    this.syncDebugWindow();
  }

  /**
   * Mount / unmount the floating debug window to match config.
   * When `enabled` is omitted, reads `combatDebugWindow` from save config.
   */
  syncDebugWindow(enabled?: boolean): void {
    const on = typeof enabled === 'boolean'
      ? enabled
      : this._runtime.saveConfig.get().combatDebugWindow;
    if (on) {
      if (!this._debugWindow) this._debugWindow = new CombatDebugWindow(this._debugStore);
      this._debugWindow.mount();
    } else {
      this._debugWindow?.unmount();
    }
  }

  /**
   * Debug helper: collect combat state with session boundary detection.
   */
  collectCombatState(): StateSnapshot | null {
    if (this._lifecycleState.phase !== 'active') return null;
    return collectStateSnapshot(this._anchorState, this._turnIndex);
  }

  /**
   * Debug helper: return latest completed extraction (read-only).
   */
  extractCombatEvents(): TurnExtractionResult | null {
    if (!this._latestTurnExtraction) {
      if (this._lifecycleState.phase === 'active') {
        logger.info(
          'No completed extraction for current passage yet. ' +
          'Wait until passage render finishes.',
        );
      }
      return null;
    }

    if (this._lifecycleState.phase === 'inactive') {
      return null;
    }

    return this._latestTurnExtraction;
  }

  /**
   * Debug helper: render the full multi-turn chat (system prompt + history +
   * current turn user message) for the latest completed turn.
   *
   * Returns a readable transcript string, or null if no extraction is
   * available (not in combat or no completed turn).
   *
   * @param config SaveConfig for template and feature flags.
   */
  debugRenderPrompt(config: SaveConfig): string | null {
    if (!this._latestTurnExtraction) {
      logger.info('No completed extraction — cannot render prompt');
      return null;
    }

    const ext = this._latestTurnExtraction;
    const { messages } = this._buildChatMessages(ext, '', config);

    const parts = messages.map((m) => {
      if (m.role === 'system') return `=== SYSTEM PROMPT ===\n${m.content}`;
      if (m.role === 'assistant') return `=== ASSISTANT (recorded narrative) ===\n${m.content}`;
      const header = /^\[Turn[^\]]*\]/.exec(m.content)?.[0] ?? '[USER]';
      return `=== USER ${header} ===\n${m.content}`;
    });
    return parts.join('\n\n');
  }

  /**
   * Build the render context for a turn (shared by prompt building and debug).
   */
  private _buildPromptRenderContext(
    extraction: TurnExtractionResult,
    originalText: string,
    config: SaveConfig,
  ): PromptRenderContext {
    const windowK = config.combatHistoryWindowTurns;
    // The sliding window must exclude the current turn's own record: when
    // regenerating, the model should not see the attempt it is being asked
    // to redo.  `upToTurnIndex` also drops turns from an abandoned timeline
    // after a rewind, which would otherwise leak future events.
    const previousOutputs = this.getPreviousOutputs(windowK, extraction.turnIndex);

    return {
      state: extraction.state,
      prevState: extraction.prevState ?? null,
      events: extraction.events,
      intent: extraction.intent,
      delta: extraction.delta,
      turnIndex: extraction.turnIndex,
      previousOutputs,
      includeOriginalText: config.combatIncludeOriginalText,
      originalText,
      preCombatContext: this._preCombatContext,
      infoToggles: config.combatInfoToggles,
    };
  }

  /**
   * Build the multi-turn chat request for a turn.
   *
   * Message layout:
   *   system     — configured prompt template (default: static system prompt)
   *   user/assistant pairs — recent recorded turns (exact userMessage + text)
   *   user       — current turn: full state (turn 1) or incremental
   *                `<turn_input>` + `<state_changes>` (later turns)
   */
  private _buildChatMessages(
    extraction: TurnExtractionResult,
    originalText: string,
    config: SaveConfig,
  ): { messages: ChatMessage[]; currentUserMessage: string } {
    const ctx = this._buildPromptRenderContext(extraction, originalText, config);
    const template = config.combatPromptTemplate || DEFAULT_COMBAT_PROMPT_TEMPLATE;
    // `renderPrompt` keeps legacy custom templates (with {{macros}}) working;
    // the default system prompt is static and passes through unchanged.
    const systemPrompt = renderPrompt(template, ctx);
    const currentUserMessage = buildTurnUserMessage(ctx);

    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt },
    ];
    for (const entry of ctx.previousOutputs) {
      // Only entries generated with a stored user message can be replayed as
      // a faithful user/assistant pair.
      if (!entry.userMessage) continue;
      messages.push({ role: 'user', content: entry.userMessage });
      messages.push({ role: 'assistant', content: entry.text });
    }
    messages.push({ role: 'user', content: currentUserMessage });

    return { messages, currentUserMessage };
  }

  /** Generate a short unique combat session ID. */
  private _newCombatId(): string {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  /** Reset all combat session tracking state. */
  private _resetCombatSession(): void {
    // Entity Anchor
    this._anchorState.initialNames.clear();
    this._anchorState.prevNames.clear();
    this._anchorState.hintedSwitches.clear();
    // Turn tracking
    this._turnIndex = 0;
    this._turnByMoment = new WeakMap();
    this._nextTurnIndex = 0;
    this._indexByTurn.clear();
    this._maxActiveIndex = -1;
    this._pendingIntent = null;
    this._latestTurnExtraction = null;
    this._extractionByTurn.clear();
    this._eventExtractor.reset();
    // Narrative History
    this._combatId = this._newCombatId();
    this._narrativeOutputs = [];
    const storedAuto = localStorage.getItem(LS_KEY_AUTO_GENERATE);
    this._sessionAutoGenerate = storedAuto === null ? true : storedAuto === '1';
    // Pre-combat context: snapshot the recent non-combat passage buffer
// (captured on `:passageend` while out of combat) before clearing it for
// the next combat session.
    this._preCombatContext = this._buildPreCombatContext();
    this._recentNonCombatSteps = [];
    logger.debug(
      `New combat session — tracking state reset (combatId=${this._combatId})`,
    );
    if (this._preCombatContext) {
      const steps = this._preCombatContext.steps ?? [];
      logger.info(
        `Pre-combat context captured: steps=${steps.length} ` +
        `passages=[${steps.map((s) => s.passageName).join(', ')}], ` +
        `textLen=${this._preCombatContext.renderedText.length}`,
      );
    }
  }

  /** Release retained combat-session data after the cooldown passage completes. */
  private _releaseCombatSession(): void {
    this._anchorState.initialNames.clear();
    this._anchorState.prevNames.clear();
    this._anchorState.hintedSwitches.clear();
    this._turnIndex = 0;
    this._turnByMoment = new WeakMap();
    this._nextTurnIndex = 0;
    this._indexByTurn.clear();
    this._maxActiveIndex = -1;
    this._pendingIntent = null;
    this._latestTurnExtraction = null;
    this._extractionByTurn.clear();
    this._eventExtractor.reset();
    this._combatId = '';
    this._narrativeOutputs = [];
    this._preCombatContext = null;
  }

  /**
   * Build PreCombatContext from the recent non-combat passage buffer.
   * Returns the last N passages (oldest → newest) according to the
   * `combatPreCombatSteps` setting; 0 disables pre-combat context.
   * Falls back to the stashed outgoing passage when no buffer entries exist
   * (e.g. combat triggered without a captured non-combat passage end).
   */
  private _buildPreCombatContext(): PreCombatContext | null {
    const rawLimit = Number(this._runtime.saveConfig.get().combatPreCombatSteps);
    const stepLimit = Number.isFinite(rawLimit)
      ? Math.max(0, Math.min(MAX_PRECOMBAT_HISTORY_STEPS, Math.round(rawLimit)))
      : 1;
    if (stepLimit <= 0) return null;

    let steps: PreCombatStep[] = this._recentNonCombatSteps
      .slice(-stepLimit)
      .map((step) => ({ ...step }));

    if (steps.length === 0 && (this._lastOutgoingPassageName || this._lastOutgoingText)) {
      steps = [{
        passageName: this._lastOutgoingPassageName,
        renderedText: this._lastOutgoingText,
      }];
    }
    if (steps.length === 0) return null;

    const latest = steps[steps.length - 1];
    return {
      passageName: latest.passageName,
      renderedText: latest.renderedText,
      steps,
    };
  }

  /**
   * Capture the just-finished non-combat passage into the rolling
   * pre-combat history buffer. Called from `:passageend` only while both the
   * previous and current lifecycle phases are inactive (so combat turns,
   * closing passages and cooldown passages are excluded).
   */
  private _capturePreCombatPassage(): void {
    const V = (window as any).SugarCube?.State?.variables;
    if (V?.combat === 1) return;

    const passageName = V?.passage
      ?? (window as any).SugarCube?.State?.passage
      ?? '';
    const passageEl = document.querySelector('#passages .passage');
    const renderedText = passageEl
      ? trimPassageText(extractNarrativeText(passageEl))
      : '';

    if (!passageName && !renderedText) return;

    const last = this._recentNonCombatSteps[this._recentNonCombatSteps.length - 1];
    if (last && last.passageName === passageName && last.renderedText === renderedText) {
      // Replaying the same passage (rewind / redo) should not duplicate it.
      return;
    }

    this._recentNonCombatSteps.push({ passageName, renderedText });
    if (this._recentNonCombatSteps.length > MAX_PRECOMBAT_HISTORY_STEPS) {
      this._recentNonCombatSteps.splice(
        0,
        this._recentNonCombatSteps.length - MAX_PRECOMBAT_HISTORY_STEPS,
      );
    }
  }

  /**
   * Stash the outgoing passage's name & rendered text.
   *
   * Called at every `:passagestart`.  At this point the old passage's DOM
   * is still in `#passages .passage` and `$passage` still holds the previous
   * passage name (PassageHeader hasn't run yet).
   */
  private _stashOutgoingPassage(): void {
    const V = (window as any).SugarCube?.State?.variables;
    this._lastOutgoingPassageName = V?.passage ?? '';

    const passageEl = document.querySelector('#passages .passage');
    this._lastOutgoingText = passageEl
      ? trimPassageText(extractNarrativeText(passageEl))
      : '';
  }

  /**
   * Keep combat-session state in sync with live SugarCube state.
   */
  private _syncCombatSessionState(): SessionLifecycleTransition {
    const V = (window as any).SugarCube?.State?.variables;
    const transition = advanceSessionLifecycle(this._lifecycleState, {
      sessionActive: V?.combat === 1,
    });
    this._lifecycleState = transition.state;

    if (transition.shouldStartSession) {
      this._resetCombatSession();
    } else if (transition.sessionEnded) {
      logger.debug(
        `Combat session entered cooldown (combatId=${this._combatId}, turns=${this._narrativeOutputs.length})`,
      );
    } else if (transition.shouldCleanupSession) {
      logger.debug(
        `Combat session cleaned up (combatId=${this._combatId}, turns=${this._narrativeOutputs.length})`,
      );
      this._releaseCombatSession();
    }

    return transition;
  }

  /**
   * Bind lifecycle hooks used by M3 extraction.
   */
  private _ensureHooksBound(): void {
    if (this._hooksBound) return;

    const jq = (window as any).jQuery ?? (window as any).$;
    if (typeof jq !== 'function') {
      logger.warn('Cannot bind hooks: jQuery unavailable');
      return;
    }

    // ── jQuery passage lifecycle events ──
    const $doc = jq(document);
    $doc.on(':passagestart', () => this._onPassageStart());
    $doc.on(':passageend', () => this._onPassageEnd());
    this._hooksBound = true;
    logger.info('Hooks bound (:passagestart/:passageend)');
  }

  /**
   * Passage start handler: latch intent before turn logic clears action vars.
   * Also aborts any in-flight generation from the previous turn.
   *
   * IMPORTANT: At `:passagestart` the old passage's DOM is still in
   * `#passages .passage` and `$passage` still holds the old name.
   * We stash the DOM text unconditionally so that if `$combat` is set
   * during the *render* of the incoming passage, `_resetCombatSession()`
   * (which fires at `:passageend`) can use the correct pre-combat content.
   */
  private _onPassageStart(): void {
    // Abort any in-flight LLM generation (previous turn)
    if (this._generationAbort) {
      this._generationAbort.abort();
      this._generationAbort = null;
    }

    // Stash outgoing passage info (old DOM is still present at :passagestart).
    this._stashOutgoingPassage();

    const lifecycle = this._syncCombatSessionState();
    if (lifecycle.phase !== 'active') {
      this._pendingIntent = null;
      return;
    }

    const intent = captureIntent();
    this._pendingIntent = intent;

    if (!intent) {
      logger.warn('Failed to capture intent at :passagestart');
      return;
    }

    logger.info('Intent captured at :passagestart');
  }

  /**
   * Resolve the turn index for the passage currently on screen.
   *
   * The index is bound to the SugarCube history moment, so replaying a
   * passage (rewind via `Engine.goTo`, or redo) yields the index it had the
   * first time round instead of claiming a new turn.
   *
   * Falls back to a plain counter when no history is available (early boot,
   * unit tests), which reproduces the previous behaviour exactly.
   */
  private _assignTurnIndex(): number {
    const State = (window as any).SugarCube?.State;
    const history = State?.history;
    const activeIndex = State?.activeIndex;
    const moment = Array.isArray(history) && typeof activeIndex === 'number'
      ? history[activeIndex]
      : null;

    let turnIndex: number;

    if (moment && typeof moment === 'object') {
      const known = this._turnByMoment.get(moment);
      if (known !== undefined) {
        turnIndex = known;
        logger.debug(
          `Revisited moment → reusing turn ${turnIndex} (activeIndex=${activeIndex})`,
        );
      } else {
        // A brand-new moment sitting below the deepest point this session has
        // already reached means the player rewound and took a different
        // branch.  SugarCube's `historyCreate` silently splices away the
        // abandoned moments, so drop our records for them as well — otherwise
        // those never-happened turns would be fed back as "previous
        // narration".  Guarded on a genuine rewind so ordinary index drift
        // (e.g. old moments expiring past `maxStates`) cannot trigger it.
        if (typeof activeIndex === 'number' && activeIndex < this._maxActiveIndex) {
          this._pruneAbandonedTimeline(activeIndex);
        }
        turnIndex = this._nextTurnIndex;
        this._nextTurnIndex += 1;
        this._turnByMoment.set(moment, turnIndex);
      }
    } else {
      // No SugarCube history — degrade to the legacy monotonic counter.
      turnIndex = this._nextTurnIndex;
      this._nextTurnIndex += 1;
    }

    this._indexByTurn.set(
      turnIndex,
      typeof activeIndex === 'number' ? activeIndex : -1,
    );
    if (typeof activeIndex === 'number') {
      this._maxActiveIndex = Math.max(this._maxActiveIndex, activeIndex);
    }
    this._turnIndex = turnIndex;
    return turnIndex;
  }

  /**
   * Drop records belonging to moments the player can no longer reach.
   *
   * @param activeIndex History index of the moment about to be recorded; any
   *                    turn sitting at or after it belonged to the branch that
   *                    `historyCreate` just discarded.
   */
  private _pruneAbandonedTimeline(activeIndex: number): void {
    const abandoned: number[] = [];
    for (const [turnIndex, historyIndex] of this._indexByTurn) {
      if (historyIndex >= activeIndex) abandoned.push(turnIndex);
    }
    if (abandoned.length === 0) return;

    const drop = new Set(abandoned);
    for (const turnIndex of abandoned) {
      this._indexByTurn.delete(turnIndex);
      this._extractionByTurn.delete(turnIndex);
    }
    this._narrativeOutputs = this._narrativeOutputs.filter(
      (entry) => !drop.has(entry.turnIndex),
    );
    logger.info(
      `Branch switch — discarded ${abandoned.length} abandoned turn(s) ` +
      `(turns ${abandoned.join(', ')})`,
    );
  }

  /**
   * Passage end handler: compute delta, normalize events, and trigger generation.
   */
  private _onPassageEnd(): void {
    // Capture the previous lifecycle phase before syncing: this lets us
    // distinguish a normal non-combat passage from a combat closing passage
    // that transitions from cooldown → inactive during cleanup.
    const phaseBeforeEnd = this._lifecycleState.phase;
    const lifecycle = this._syncCombatSessionState();
    if (phaseBeforeEnd === 'inactive' && lifecycle.phase === 'inactive') {
      this._capturePreCombatPassage();
    }
    if (lifecycle.phase === 'cooldown') {
      this._pendingIntent = null;

      // ── Closing ("finale") passage ──
      //
      // DoL ends combat from a dedicated closing passage (e.g.
      // `Molestation Ejaculation`, `Xxx Finish`) that runs `<<ejaculation>>`
      // and then `<<endcombat>>` inside the same render, so `$combat` is
      // already 0 when `:passageend` fires.  This passage is NOT a normal
      // action turn, yet it is where the enemy climax/ejaculation and the
      // post-combat state (body liquids, stats, arousal...) actually happen.
      //
      // Previously this branch re-used the PREVIOUS turn's extraction as an
      // ephemeral block: same turn index, stale state/events (no ejaculation
      // signal) and a PreviousNarration window that excluded the immediately
      // preceding turn.  Now we build a real finale extraction from the
      // post-combat live state (diffed from the last active turn) and give it
      // its own turn index so it is recorded, replayable and sees the last
      // turn's narration.
      const prevExtraction = this._latestTurnExtraction;
      if (!prevExtraction) {
        logger.info('Combat ended without a tracked combat turn — skipping closing narration');
        return;
      }

      const turnIndex = this._assignTurnIndex();
      const cachedFinale = this._extractionByTurn.get(turnIndex);
      if (cachedFinale) {
        logger.info(`finale turn=${turnIndex} revisited — reusing cached extraction`);
        this._latestTurnExtraction = cachedFinale;
        void this._maybeGenerateNarration(cachedFinale);
        return;
      }

      const finale = this._eventExtractor.extractFinaleEvents(
        this._anchorState,
        turnIndex,
        prevExtraction,
      );
      if (!finale) return;

      this._latestTurnExtraction = finale;
      this._extractionByTurn.set(finale.turnIndex, finale);

      logger.info(
        `finale turn=${finale.turnIndex} events=${finale.events.length} ` +
        `climax=${finale.state.combat.finaleClimax}`,
      );
      void this._maybeGenerateNarration(finale);
      return;
    }

    if (lifecycle.phase !== 'active') {
      this._pendingIntent = null;
      return;
    }

    const turnIndex = this._assignTurnIndex();

    // Replayed passage (rewind/redo): reuse the extraction this turn produced
    // the first time. Re-diffing here would compare against the abandoned
    // future and yield events that never happened on the current timeline.
    const cachedExtraction = this._extractionByTurn.get(turnIndex);
    if (cachedExtraction) {
      logger.info(`turn=${turnIndex} revisited — reusing cached extraction`);
      this._pendingIntent = null;
      this._latestTurnExtraction = cachedExtraction;
      // Realign the diff baseline so the *next* turn diffs from here.
      this._eventExtractor.seedPrevState(cachedExtraction.state);
      void this._maybeGenerateNarration(cachedExtraction);
      return;
    }

    const result = this._eventExtractor.extractTurnEvents(
      this._anchorState,
      turnIndex,
      this._pendingIntent,
    );
    this._pendingIntent = null;

    if (!result) return;

    this._latestTurnExtraction = result;
    this._extractionByTurn.set(result.turnIndex, result);

    logger.info(
      `turn=${result.turnIndex} events=${result.events.length} intent=${result.intentSource}`,
    );

    // M5: Fire-and-forget async generation (never blocks passage flow)
    void this._maybeGenerateNarration(result);
  }

  // ── M5: One Shot Generation ────────────────────────────────

  /**
   * Orchestrate one-shot narration generation for a completed turn.
   *
   * Checks config, builds prompt, calls LLM, and updates the UI block.
   * `record` mode appends/replaces session history; `ephemeral` mode is used
   * for the immediate post-combat closing block and does not mutate history.
   * Runs asynchronously — never blocks the passage transition.
   * Errors are caught and displayed in the UI block; combat flow
   * is never interrupted (§3.8.2 constraint).
   */
  private async _maybeGenerateNarration(
    extraction: TurnExtractionResult,
    persistenceMode: NarrationPersistenceMode = 'record',
  ): Promise<void> {
    // ── Pre-checks ──
    const config = this._runtime.saveConfig.get();
    if (!config.enableCombatNarrator) return;

    // M5 only handles one_shot; ReAct handled by M6
    if (config.combatGenerationMode !== 'one_shot') {
      logger.debug('Generation mode is not one_shot — skipping');
      return;
    }

    const settings = this._runtime.settings.get();
    if (!settings.apiUrl || !settings.apiKey || !settings.modelName) {
      logger.warn('LLM not configured — skipping narration');
      return;
    }

    // Session-level auto-generate toggle (controlled by in-block checkbox)
    // Even when paused, we still insert a block so the user can re-enable.
    const autoEnabled = this._sessionAutoGenerate;

    // ── Collect original text (if enabled, before we insert our block) ──
    let originalText = '';
    if (config.combatIncludeOriginalText) {
      const isFinale = extraction.state.combat.finale === true;
      originalText = this._collectOriginalText(
        isFinale ? FINALE_PASSAGE_TEXT_LIMIT : DEFAULT_PASSAGE_TEXT_LIMIT,
      );
    }

    // ── Insert loading block into DOM with regenerate callback ──
    const block = insertNarrationBlock({
      turnIndex: extraction.turnIndex,
      onRegenerate: (blk) => {
        this._handleRegenerate(blk, extraction, originalText, persistenceMode);
      },
      autoGenerateEnabled: this._sessionAutoGenerate,
      onToggleAutoGenerate: (enabled) => {
        this._sessionAutoGenerate = enabled;
        localStorage.setItem(LS_KEY_AUTO_GENERATE, enabled ? '1' : '0');
        logger.info(`Auto-generate ${enabled ? 'enabled' : 'disabled'} (persisted)`);
      },
    });
    if (!block) {
      logger.warn('Could not insert narration block — passage container not found');
      return;
    }

    // If auto-generate is disabled, show paused state instead of calling LLM
    if (!autoEnabled) {
      renderNarrationPaused(block);
      logger.debug('Auto-generate disabled for this session — block shown as paused');
      return;
    }

    // ── Rewind replay ──
    // DoL's history navigation re-enters a passage we already narrated
    // (`Engine.goTo` → `:passageend`).  `_assignTurnIndex` preserved the turn
    // number, so finding a record here means "this turn already has a
    // narration" — re-render it rather than paying for a second generation.
    if (persistenceMode === 'record') {
      const recorded = this._narrativeOutputs.find(
        (entry) => entry.turnIndex === extraction.turnIndex,
      );
      if (recorded) {
        renderNarrationSuccess(block, recorded.text);
        logger.info(
          `Replaying recorded narration for turn ${extraction.turnIndex} ` +
          `(len=${recorded.text.length})`,
        );
        return;
      }
    }

    // ── Run LLM generation on the block ──
    await this._runGenerationOnBlock(block, extraction, originalText, false, persistenceMode);
  }

  /**
   * Regenerate callback: reset block to loading state and re-run generation.
   * Replaces the last narrative output on success (instead of appending).
   */
  private _handleRegenerate(
    block: HTMLElement,
    extraction: TurnExtractionResult,
    originalText: string,
    persistenceMode: NarrationPersistenceMode,
  ): void {
    // Abort any in-flight generation
    if (this._generationAbort) {
      this._generationAbort.abort();
      this._generationAbort = null;
    }

    renderNarrationLoading(block);
    void this._runGenerationOnBlock(block, extraction, originalText, true, persistenceMode);
  }

  /**
   * Core LLM generation logic — shared by initial generation and regeneration.
   *
   * @param block         Target DOM block to update
   * @param extraction    Turn extraction result (events, state, intent)
   * @param originalText  Original passage text (or empty)
   * @param isRegenerate  If true, replaces the last narrative output instead of appending
   */
  private async _runGenerationOnBlock(
    block: HTMLElement,
    extraction: TurnExtractionResult,
    originalText: string,
    isRegenerate: boolean,
    persistenceMode: NarrationPersistenceMode,
  ): Promise<void> {
    const config = this._runtime.saveConfig.get();
    const settings = this._runtime.settings.get();
    const shouldPersist = persistenceMode === 'record';

    // ── Build multi-turn chat messages ──
    // system = configured system prompt; history = recent user/assistant
    // pairs; final user = current turn (full state on turn 1, incremental
    // state_changes afterwards).
    const { messages, currentUserMessage } = this._buildChatMessages(extraction, originalText, config);

    // Record the complete raw request context for the debug window when enabled.
    const debugRecord: CombatDebugRecord | null = config.combatDebugWindow
      ? this._debugStore.begin({
          mode: 'combat',
          combatId: this._combatId,
          turnIndex: extraction.turnIndex,
          isRegenerate,
          persistenceMode,
          model: settings.modelName,
          params: {
            generationMode: config.combatGenerationMode,
            historyWindowTurns: config.combatHistoryWindowTurns,
            temperature: config.combatTemperature,
            maxTokens: config.combatMaxTokens,
            thinkingEffort: config.combatThinkingEffort,
          },
          messages: messages.map((m) => ({ role: m.role, content: m.content })),
        })
      : null;

    // ── Call LLM ──
    const abort = new AbortController();
    this._generationAbort = abort;

    const llmOptions: LLMGenerateOptions = {
      temperature: config.combatTemperature,
      maxTokens: config.combatMaxTokens,
      // Always explicit, even when 'off': DeepSeek enables thinking by
      // default, so omitting the field would silently slow every turn down.
      thinkingEffort: config.combatThinkingEffort,
    };

    let streamed = '';
    let reasoning = '';
    let rawText = '';

    try {
      logger.info(`${isRegenerate ? 'Regenerating' : 'Generating'} narration for turn ${extraction.turnIndex}...`);

      // Stream into the block so the first words land within a few hundred
      // milliseconds instead of after the whole passage is generated.
      //
      // Post-processing is deliberately NOT applied per-token: the regex is
      // written against the complete output and would mis-fire on arbitrary
      // boundaries.  Streamed frames therefore show raw text; the final
      // `renderNarrationSuccess` below commits the processed result.
      const stream = new NarrationStream(block);
      try {
        rawText = await this._runtime.llm.chatStream(
          messages,
          settings,
          {
            onToken: (chunk) => {
              streamed += chunk;
              stream.update(streamed);
            },
            onReasoningToken: (chunk) => {
              reasoning += chunk;
              stream.updateReasoning(reasoning);
            },
          },
          abort.signal,
          llmOptions,
        );
      } finally {
        stream.cancel();
      }

      // Check if aborted while waiting
      if (abort.signal.aborted) {
        this._debugStore.update(debugRecord, {
          status: 'aborted',
          finishedAt: Date.now(),
          rawOutput: rawText || streamed,
          reasoning,
          errorMessage: 'Aborted',
        });
        return;
      }

      const text = rawText;

      if (text && text.trim()) {
        // Apply post-processing regex if configured.
        // If regex config is invalid, do not fall back to raw text:
        // fail this block so history never records unprocessed output.
        const processed = this._applyPostProcessRegex(text.trim(), config);
        if (processed == null) {
          const msg = 'Invalid post-process regex config';
          renderNarrationError(block, t('combat.generation_failed'), msg);
          logger.warn(msg);
          this._debugStore.update(debugRecord, {
            status: 'postprocess_error',
            finishedAt: Date.now(),
            rawOutput: rawText,
            reasoning,
            errorMessage: msg,
          });
          return;
        }
        if (shouldPersist) {
          // Replace when this turn already has a record (regenerate, or a
          // rewind followed by regenerate), otherwise append.
          //
          // Matching on the turn index rather than "the last entry" matters
          // after a rewind: the target turn is no longer the most recent one,
          // so replacing the tail would clobber an unrelated narration while
          // appending would leave two records for the same turn.
          this.replaceNarrativeOutput(extraction.turnIndex, processed, currentUserMessage);
        }
        renderNarrationSuccess(block, processed);
        renderNarrationReasoningDone(block, reasoning.length);
        this._debugStore.update(debugRecord, {
          status: 'success',
          finishedAt: Date.now(),
          rawOutput: rawText,
          reasoning,
          processedOutput: processed,
        });
        logger.info(
          `Narration ${isRegenerate ? 'regenerated' : 'generated'} ` +
          `(turn=${extraction.turnIndex}, len=${processed.length})`,
        );
      } else {
        renderNarrationError(block, t('combat.generation_failed'), 'Empty response from LLM');
        logger.warn('LLM returned empty text for narration');
        this._debugStore.update(debugRecord, {
          status: 'empty',
          finishedAt: Date.now(),
          rawOutput: rawText,
          reasoning,
          errorMessage: 'Empty response from LLM',
        });
      }
    } catch (err: unknown) {
      // Aborted by a passage change or a regenerate click. Check the signal
      // first: `chatStream` rethrows a classified LLMError (AbortError is
      // mapped to TIMEOUT), so the DOMException check below rarely matches.
      if (abort.signal.aborted) {
        logger.debug('Narration generation aborted');
        this._debugStore.update(debugRecord, {
          status: 'aborted',
          finishedAt: Date.now(),
          rawOutput: rawText || streamed,
          reasoning,
          errorMessage: 'Aborted',
        });
        return;
      }
      // AbortError is expected when passage changes mid-generation
      if (err instanceof DOMException && err.name === 'AbortError') {
        logger.debug('Narration generation aborted (passage changed)');
        this._debugStore.update(debugRecord, {
          status: 'aborted',
          finishedAt: Date.now(),
          rawOutput: rawText || streamed,
          reasoning,
          errorMessage: 'Aborted',
        });
        return;
      }
      // Classify into structured LLMError
      const llmError = classifyError(err);
      logger.error('Narration generation failed:', llmError.type, llmError.message);
      this._debugStore.update(debugRecord, {
        status: 'error',
        finishedAt: Date.now(),
        rawOutput: rawText || streamed,
        reasoning,
        errorMessage: llmError.message,
        errorDetail: llmError.detail ?? null,
      });
      // Update block only if it's still in the DOM
      if (block.isConnected) {
        renderNarrationError(block, llmError.message, llmError.detail);
      }
    } finally {
      if (this._generationAbort === abort) {
        this._generationAbort = null;
      }
    }
  }

  /**
   * Return the current passage's narrative text.
   *
   * At `:passageend` the DOM `#passages .passage` contains the fully
   * rendered current passage.  We use clone-and-strip to extract
   * narrative-only text, filtering out interactive controls and UI.
   */
  private _collectOriginalText(maxLen: number = DEFAULT_PASSAGE_TEXT_LIMIT): string {
    const passageEl = document.querySelector('#passages .passage');
    if (!passageEl) return '';
    return trimPassageText(extractNarrativeText(passageEl), maxLen);
  }

  /**
   * Apply post-processing regex to LLM output text.
   * Returns null when regex config is invalid, so caller can fail safely
   * instead of storing unprocessed raw text into narrative history.
   */
  private _applyPostProcessRegex(text: string, config: SaveConfig): string | null {
    const pattern = config.combatPostProcessPattern;
    if (!pattern) return text;

    const match = /^\/(.+)\/([gimsuy]*)$/.exec(pattern);
    if (!match) {
      logger.warn('Post-process regex format invalid');
      return null;
    }

    try {
      const regex = new RegExp(match[1], match[2]);
      const result = text.replace(regex, config.combatPostProcessReplacement);
      if (result !== text) {
        logger.debug('Post-process regex applied');
      }
      return result;
    } catch (err) {
      logger.warn('Post-process regex failed:', err instanceof Error ? err.message : String(err));
      return null;
    }
  }
}
