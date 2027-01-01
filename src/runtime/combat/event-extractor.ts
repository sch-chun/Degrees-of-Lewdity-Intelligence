/**
 * EventExtractor — orchestrates the mechanism event extraction pipeline (§3.3).
 *
 * Coordinates IntentCapture → StateSnapshot → DeltaComputer → EventNormalizer
 * to produce a list of MechanismEvent for each combat turn.
 *
 * Usage:
 *   const extractor = new EventExtractor();
 *   // ... each turn:
 *   const result = extractor.extractTurnEvents(anchorState, turnIndex);
 *
 * Session management: Call `reset()` when a new combat session begins.
 *
 * Timing model:
 *   Preferred flow is two-phase per passage-turn:
 *   1) `:passagestart` captures and latches intent
 *   2) `:passageend` calls extractTurnEvents() with the latched intent
 *
 *   For debug/manual calls, extractTurnEvents() still supports live intent
 *   capture if no latched intent is passed.
 */
import { Logger } from '../../utils/logger.js';
import { collectStateSnapshot } from './state-collector.js';
import { captureIntent, emptyIntent, hasActiveIntent } from './intent-capture.js';
import { computeDelta } from './delta-computer.js';
import { normalizeEvents, normalizeFinaleEvents } from './event-normalizer.js';
import type {
  StateSnapshot,
  IntentSnapshot,
  MechanismEvent,
  EntityAnchorState,
  ExtractionContext,
  DeltaSnapshot,
} from './types.js';

const logger = new Logger('Combat/EventExtractor');

/** Result returned by the EventExtractor for one turn. */
export interface TurnExtractionResult {
  /** The turn index for this extraction. */
  turnIndex: number;
  /** Current state snapshot. */
  state: StateSnapshot;
  /** Previous turn's state snapshot used as the diff baseline (null on first turn). */
  prevState: StateSnapshot | null;
  /** Intent snapshot (may contain all-zero if captured after <<turnend>>). */
  intent: IntentSnapshot;
  /** Delta from previous turn (null for first extraction). */
  delta: DeltaSnapshot | null;
  /** Normalized mechanism events (empty on first extraction). */
  events: MechanismEvent[];
  /** Whether intent was available (non-zero action variables). */
  intentAvailable: boolean;
  /** Where intent came from for this extraction ('none' for the finale passage). */
  intentSource: 'latched' | 'live' | 'none';
}

export class EventExtractor {
  /** Previous turn's state snapshot for diffing. */
  private _prevState: StateSnapshot | null = null;
  /** Previous turn's intent (for reference). */
  private _prevIntent: IntentSnapshot | null = null;

  /**
   * Reset all stored state. Call when a new combat session begins.
   */
  reset(): void {
    this._prevState = null;
    this._prevIntent = null;
    logger.debug('EventExtractor reset');
  }

  /**
   * Restore the diff baseline to a known snapshot.
   *
   * Needed after a history rewind: the extractor's `_prevState` still holds
   * the state of the *abandoned* future, so the next delta would be computed
   * against the wrong baseline (and can even come out inverted).  Seeding it
   * with the rewound turn's own snapshot makes the following turn diff from
   * where the player actually is.
   */
  seedPrevState(state: StateSnapshot | null): void {
    this._prevState = state;
    logger.debug('EventExtractor baseline restored');
  }

  /**
   * Extract mechanism events for the current turn.
   *
   * @param anchorState    Entity Anchor tracking (shared with StateCollector).
   * @param turnIndex      Current (mod-tracked) turn number.
   * @param latchedIntent  Optional intent captured at `:passagestart`.
   * @returns              Extraction result, or null if not in combat.
   */
  extractTurnEvents(
    anchorState: EntityAnchorState,
    turnIndex: number,
    latchedIntent?: IntentSnapshot | null,
  ): TurnExtractionResult | null {
    // 1. Resolve intent (prefer latched start-of-turn capture).
    const intentSource: 'latched' | 'live' = latchedIntent ? 'latched' : 'live';
    const intent = latchedIntent ?? captureIntent();
    if (!intent) {
      logger.warn('Cannot capture intent — SugarCube state unavailable');
      return null;
    }

    // 2. Collect current state snapshot.
    const state = collectStateSnapshot(anchorState, turnIndex);
    if (!state) {
      // Not in combat or state unavailable.
      return null;
    }

    const intentAvailable = hasActiveIntent(intent);
    const prevState = this._prevState;
    let delta: DeltaSnapshot | null = null;
    let events: MechanismEvent[] = [];

    // 3. If we have a previous snapshot, compute delta and normalize events.
    if (prevState) {
      delta = computeDelta(prevState, state);

      const ctx: ExtractionContext = {
        intent,
        delta,
        prevState,
        currState: state,
      };

      events = normalizeEvents(ctx);

      if (!intentAvailable && intentSource === 'live') {
        logger.info(
          'Intent variables are zero (likely captured after <<turnend>>). ' +
          'Intent-dependent events (humiliation, boundary_request) may be missing.',
        );
      }

      logger.info(
        `Turn ${turnIndex}: extracted ${events.length} event(s)` +
        (intentAvailable ? '' : ' (no intent)') +
        ` [intent=${intentSource}]`,
      );
    } else {
      logger.info(`Turn ${turnIndex}: first extraction — no delta (baseline snapshot stored)`);
    }

    // 4. Store current state for next turn's diff.
    this._prevState = state;
    this._prevIntent = intent;

    return {
      turnIndex,
      state,
      prevState,
      intent,
      delta,
      events,
      intentAvailable,
      intentSource,
    };
  }

  /**
   * Extract the closing ("finale") passage extraction.
   *
   * DoL's closing passage (e.g. `Molestation Ejaculation`, `Xxx Finish`) is a
   * complete passage of its own — typically the ONLY place `<<ejaculation>>`
   * runs for human enemies — and calls `<<endcombat>>` before `:passageend`,
   * so `$combat` is already 0 and the regular collection pipeline skips it.
   *
   * We therefore collect a fresh post-combat snapshot from the live variables
   * (falling back to the last turn's snapshot for everything `<<endcombat>>`
   * wiped — NPC list, enemy identity, ...) and diff it against the last active
   * turn.  The resulting extraction carries:
   * - the post-ejaculation body liquids / stats / player status;
   * - an `orgasm.enemy` event when the closing passage executed `<<ejaculation>>`;
   * - `state.combat.finale = true` plus `finaleClimax` telling the prompt
   *   renderer whether the climax happened now, in the previous turn, or never.
   *
   * @param anchorState    Entity Anchor tracking (shared with StateCollector).
   * @param turnIndex      Turn index assigned to the closing passage moment.
   * @param prevExtraction Extraction of the last active combat turn.
   */
  extractFinaleEvents(
    anchorState: EntityAnchorState,
    turnIndex: number,
    prevExtraction: TurnExtractionResult,
  ): TurnExtractionResult | null {
    const prevState = prevExtraction.state;
    const state = collectStateSnapshot(anchorState, turnIndex, {
      postCombatFrom: prevState,
    });
    if (!state) {
      logger.warn(`Finale turn ${turnIndex}: post-combat snapshot unavailable`);
      return null;
    }

    const intent = emptyIntent();
    const delta = computeDelta(prevState, state);
    const ctx: ExtractionContext = {
      intent,
      delta,
      prevState,
      currState: state,
    };
    const events = normalizeFinaleEvents(ctx);

    const climaxThisPassage = events.some((e) => e.eventType === 'orgasm.enemy');
    const climaxPreviousTurn = prevExtraction.events.some((e) => e.eventType === 'orgasm.enemy');
    state.combat.finaleClimax = climaxThisPassage
      ? 'this_passage'
      : climaxPreviousTurn
        ? 'previous_turn'
        : 'none';

    // Advance the diff baseline to the post-combat snapshot.
    this._prevState = state;

    logger.info(
      `Finale turn ${turnIndex}: ${events.length} event(s), climax=${state.combat.finaleClimax}`,
    );

    return {
      turnIndex,
      state,
      prevState,
      intent,
      delta,
      events,
      intentAvailable: false,
      intentSource: 'none',
    };
  }
}
