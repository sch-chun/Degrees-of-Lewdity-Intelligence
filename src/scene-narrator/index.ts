/**
 * SceneNarrator — general non-combat scene description mode.
 *
 * Shares the game-state collector, information category toggles, state diff
 * serializer, narration display block and debug store with the combat narrator.
 * Combat turns are owned exclusively by CombatNarrator; this narrator only
 * runs on ordinary non-combat passages.
 */
import { Logger } from '../utils/logger.js';
import { t } from '../utils/i18n/index.js';
import { collectStateSnapshot } from '../runtime/combat/index.js';
import type {
  EntityAnchorState,
  StateSnapshot,
} from '../runtime/combat/index.js';
import type { SessionLifecyclePhase } from '../runtime/narrative/session-lifecycle.js';
import {
  extractNarrativeText,
  trimPassageText,
  pushRecentPassage,
  MAX_RECENT_PASSAGE_STEPS,
} from '../narrative/passage-text.js';
import type { PassageStep } from '../narrative/passage-text.js';
import type { NarrativeEntry } from '../combat-narrator/renderer.js';
import {
  insertNarrationBlock,
  renderNarrationSuccess,
  renderNarrationError,
  renderNarrationLoading,
  renderNarrationPaused,
  renderNarrationReasoningDone,
  NarrationStream,
} from '../combat-narrator/display.js';
import type { CombatDebugRecord, CombatDebugStore } from '../combat-narrator/debug-log.js';
import type { Runtime } from '../runtime/index.js';
import type { SaveConfig } from '../utils/settings/save.js';
import type { LLMGenerateOptions } from '../runtime/llm.js';
import { classifyError } from '../runtime/llm.js';
import {
  buildSceneMessages,
  DEFAULT_SCENE_SYSTEM_PROMPT,
} from './renderer.js';
import type { SceneRenderContext } from './renderer.js';

/** localStorage key for the scene auto-generate checkbox. */
const LS_KEY_SCENE_AUTO_GENERATE = 'doli-scene-auto-generate';

/** Character budget for current scene passage text. */
const SCENE_PASSAGE_TEXT_LIMIT = 1500;

/** Start a new scene session when location changes or in-game time jumps. */
const SCENE_SESSION_GAP_SECONDS = 6 * 3600;

const logger = new Logger('SceneNarrator');

export class SceneNarrator {
  private _runtime: Runtime;
  private readonly _debugStore: CombatDebugStore;
  private readonly _getCombatPhase: () => SessionLifecyclePhase;

  private _anchorState: EntityAnchorState = {
    initialNames: new Map(),
    prevNames: new Map(),
    hintedSwitches: new Set(),
  };
  private _hooksBound = false;
  private _generationAbort: AbortController | null = null;
  private _sessionAutoGenerate = true;
  private _hasCombatSinceScene = false;

  private _sceneId = '';
  private _turnIndex = 0;
  private _narrativeOutputs: NarrativeEntry[] = [];
  private _prevState: StateSnapshot | null = null;
  private _recentPassages: PassageStep[] = [];

  constructor(
    runtime: Runtime,
    debugStore: CombatDebugStore,
    getCombatPhase: () => SessionLifecyclePhase = () => 'inactive',
  ) {
    this._runtime = runtime;
    this._debugStore = debugStore;
    this._getCombatPhase = getCombatPhase;
    try {
      const stored = localStorage.getItem(LS_KEY_SCENE_AUTO_GENERATE);
      this._sessionAutoGenerate = stored === null ? true : stored === '1';
    } catch {
      this._sessionAutoGenerate = true;
    }
  }

  get sceneId(): string { return this._sceneId; }
  get turnIndex(): number { return this._turnIndex; }

  /** Bind lifecycle hooks (idempotent). Call at `:storyready`. */
  attach(): void {
    this._ensureHooksBound();
  }

  private _ensureHooksBound(): void {
    if (this._hooksBound) return;
    this._hooksBound = true;
    const jq = (window as any).jQuery;
    if (typeof jq !== 'function') {
      logger.warn('jQuery unavailable — scene narrator hooks not bound');
      this._hooksBound = false;
      return;
    }
    jq(document).on(':passagestart', this._onPassageStart);
    jq(document).on(':passageend', this._onPassageEnd);
    logger.info('SceneNarrator hooks bound');
  }

  private _onPassageStart = (): void => {
    if (this._generationAbort) {
      this._generationAbort.abort();
      this._generationAbort = null;
    }
  };

  private _onPassageEnd = (): void => {
    this._handlePassageEnd();
  };

  private _handlePassageEnd(): void {
    const V = (window as any).SugarCube?.State?.variables;
    if (!V) return;

    // Combat owns these passages. Reset any active scene session as soon as a
    // fight starts so the next non-combat passage opens fresh.
    if (V.combat === 1) {
      if (!this._hasCombatSinceScene) {
        this._resetSceneSession(true);
        this._hasCombatSinceScene = true;
      }
      return;
    }

    // The combat narrator processes `:passageend` before us (attached first).
    // A closing/cooldown passage still belongs to the combat narrative.
    if (this._getCombatPhase() !== 'inactive') return;
    this._hasCombatSinceScene = false;

    const passageName = String(V.passage ?? '');
    const passageEl = document.querySelector('#passages .passage');
    if (!passageEl) return;
    const originalText = trimPassageText(
      extractNarrativeText(passageEl),
      SCENE_PASSAGE_TEXT_LIMIT,
    );
    if (!originalText) return;

    const config = this._runtime.saveConfig.get();
    if (!config.enableSceneNarrator) {
      // Still maintain rolling context so enabling mid-game has short history.
      pushRecentPassage(
        this._recentPassages,
        { passageName, renderedText: originalText },
        MAX_RECENT_PASSAGE_STEPS,
      );
      return;
    }

    const settings = this._runtime.settings.get();
    if (!settings.apiUrl || !settings.apiKey || !settings.modelName) {
      logger.warn('LLM not configured — skipping scene narration');
      pushRecentPassage(
        this._recentPassages,
        { passageName, renderedText: originalText },
        MAX_RECENT_PASSAGE_STEPS,
      );
      return;
    }

    const state = collectStateSnapshot(this._anchorState, this._turnIndex, {
      allowNonCombat: true,
    });
    if (!state) {
      logger.warn('Could not collect scene state — skipping');
      return;
    }

    const prev = this._prevState;
    const locationChanged = !!prev && prev.world.location !== state.world.location;
    const timeGap = prev
      ? Math.abs((state.world.gameTimeStamp ?? 0) - (prev.world.gameTimeStamp ?? 0))
      : 0;
    const sessionReset = !prev || locationChanged || timeGap > SCENE_SESSION_GAP_SECONDS;
    if (sessionReset) {
      this._startNewSceneSession();
    }

    const turnIndex = this._turnIndex;
    const limit = Math.max(0, Math.min(10, Math.floor(config.scenePrecedingSteps ?? 0)));
    const precedingPassages = limit > 0
      ? this._recentPassages.slice(-limit).map(step => ({ ...step }))
      : [];

    // Current passage joins the recent buffer only after preceding context is captured.
    pushRecentPassage(
      this._recentPassages,
      { passageName, renderedText: originalText },
      MAX_RECENT_PASSAGE_STEPS,
    );

    const ctx: SceneRenderContext = {
      state,
      prevState: sessionReset ? null : prev,
      turnIndex,
      passageName,
      originalText,
      precedingPassages,
      previousOutputs: this._narrativeOutputs.slice(),
      infoToggles: config.combatInfoToggles,
    };

    // Advance session state for the next passage before async generation starts.
    this._prevState = state;
    this._turnIndex += 1;

    void this._maybeGenerateNarration(ctx);
  }

  private _resetSceneSession(clearRecent: boolean): void {
    this._sceneId = '';
    this._turnIndex = 0;
    this._narrativeOutputs = [];
    this._prevState = null;
    if (clearRecent) this._recentPassages = [];
  }

  private _startNewSceneSession(): void {
    this._sceneId = `scene-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    this._turnIndex = 0;
    this._narrativeOutputs = [];
    this._prevState = null;
  }

  private async _maybeGenerateNarration(ctx: SceneRenderContext): Promise<void> {
    const config = this._runtime.saveConfig.get();
    if (!config.enableSceneNarrator) return;

    const settings = this._runtime.settings.get();
    if (!settings.apiUrl || !settings.apiKey || !settings.modelName) return;

    const autoEnabled = this._sessionAutoGenerate;
    const block = insertNarrationBlock({
      turnIndex: ctx.turnIndex,
      headerLabel: t('scene.narration_header'),
      onRegenerate: (blk) => {
        this._handleRegenerate(blk, ctx);
      },
      autoGenerateEnabled: this._sessionAutoGenerate,
      onToggleAutoGenerate: (enabled) => {
        this._sessionAutoGenerate = enabled;
        try {
          localStorage.setItem(LS_KEY_SCENE_AUTO_GENERATE, enabled ? '1' : '0');
        } catch { /* ignore storage errors */ }
        logger.info(`Scene auto-generate ${enabled ? 'enabled' : 'disabled'} (persisted)`);
      },
    });
    if (!block) {
      logger.warn('Could not insert scene narration block — passage container not found');
      return;
    }

    if (!autoEnabled) {
      renderNarrationPaused(block);
      return;
    }

    await this._runGenerationOnBlock(block, ctx, false);
  }

  private _handleRegenerate(block: HTMLElement, ctx: SceneRenderContext): void {
    if (this._generationAbort) {
      this._generationAbort.abort();
      this._generationAbort = null;
    }
    renderNarrationLoading(block);
    void this._runGenerationOnBlock(block, ctx, true);
  }

  private async _runGenerationOnBlock(
    block: HTMLElement,
    ctx: SceneRenderContext,
    isRegenerate: boolean,
  ): Promise<void> {
    const config = this._runtime.saveConfig.get();
    const settings = this._runtime.settings.get();
    const systemPrompt = config.scenePromptTemplate.trim()
      ? config.scenePromptTemplate
      : DEFAULT_SCENE_SYSTEM_PROMPT;
    const { messages, currentUserMessage } = buildSceneMessages(ctx, {
      systemPrompt,
      historyWindowTurns: config.sceneHistoryWindowTurns,
    });

    const debugRecord: CombatDebugRecord | null = config.combatDebugWindow
      ? this._debugStore.begin({
          mode: 'scene',
          combatId: this._sceneId,
          turnIndex: ctx.turnIndex,
          isRegenerate,
          persistenceMode: 'record',
          model: settings.modelName,
          params: {
            generationMode: 'scene',
            historyWindowTurns: config.sceneHistoryWindowTurns,
            temperature: config.sceneTemperature,
            maxTokens: config.sceneMaxTokens,
            thinkingEffort: config.sceneThinkingEffort,
          },
          messages: messages.map((m) => ({ role: m.role, content: m.content })),
        })
      : null;

    const abort = new AbortController();
    this._generationAbort = abort;
    const llmOptions: LLMGenerateOptions = {
      temperature: config.sceneTemperature,
      maxTokens: config.sceneMaxTokens,
      thinkingEffort: config.sceneThinkingEffort,
    };

    let streamed = '';
    let reasoning = '';
    let rawText = '';

    try {
      logger.info(`${isRegenerate ? 'Regenerating' : 'Generating'} scene narration for turn ${ctx.turnIndex}...`);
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
        const processed = this._applyPostProcessRegex(text.trim(), config);
        if (processed == null) {
          const msg = 'Invalid post-process regex config';
          renderNarrationError(block, t('scene.generation_failed'), msg);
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
        this._replaceNarrativeOutput(ctx.turnIndex, processed, currentUserMessage);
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
          `Scene narration ${isRegenerate ? 'regenerated' : 'generated'} ` +
          `(turn=${ctx.turnIndex}, len=${processed.length})`,
        );
      } else {
        renderNarrationError(block, t('scene.generation_failed'), 'Empty response from LLM');
        logger.warn('LLM returned empty text for scene narration');
        this._debugStore.update(debugRecord, {
          status: 'empty',
          finishedAt: Date.now(),
          rawOutput: rawText,
          reasoning,
          errorMessage: 'Empty response from LLM',
        });
      }
    } catch (err: unknown) {
      if (abort.signal.aborted) {
        logger.debug('Scene narration generation aborted');
        this._debugStore.update(debugRecord, {
          status: 'aborted',
          finishedAt: Date.now(),
          rawOutput: rawText || streamed,
          reasoning,
          errorMessage: 'Aborted',
        });
        return;
      }
      if (err instanceof DOMException && err.name === 'AbortError') {
        logger.debug('Scene narration generation aborted (passage changed)');
        this._debugStore.update(debugRecord, {
          status: 'aborted',
          finishedAt: Date.now(),
          rawOutput: rawText || streamed,
          reasoning,
          errorMessage: 'Aborted',
        });
        return;
      }
      const llmError = classifyError(err);
      logger.error('Scene narration generation failed:', llmError.type, llmError.message);
      this._debugStore.update(debugRecord, {
        status: 'error',
        finishedAt: Date.now(),
        rawOutput: rawText || streamed,
        reasoning,
        errorMessage: llmError.message,
        errorDetail: llmError.detail ?? null,
      });
      if (block.isConnected) {
        renderNarrationError(block, llmError.message, llmError.detail);
      }
    } finally {
      if (this._generationAbort === abort) {
        this._generationAbort = null;
      }
    }
  }

  private _replaceNarrativeOutput(
    turnIndex: number,
    text: string,
    userMessage: string,
  ): void {
    const entry: NarrativeEntry = { turnIndex, text, userMessage };
    const idx = this._narrativeOutputs.findIndex(item => item.turnIndex === turnIndex);
    if (idx >= 0) {
      this._narrativeOutputs[idx] = entry;
    } else {
      this._narrativeOutputs.push(entry);
    }
  }

  private _applyPostProcessRegex(text: string, config: SaveConfig): string | null {
    const pattern = config.scenePostProcessPattern;
    if (!pattern) return text;

    const match = /^\/(.+)\/([gimsuy]*)$/.exec(pattern);
    if (!match) {
      logger.warn('Scene post-process regex format invalid');
      return null;
    }
    try {
      const regex = new RegExp(match[1], match[2]);
      return text.replace(regex, config.scenePostProcessReplacement);
    } catch (err) {
      logger.warn('Scene post-process regex failed:', err instanceof Error ? err.message : String(err));
      return null;
    }
  }
}