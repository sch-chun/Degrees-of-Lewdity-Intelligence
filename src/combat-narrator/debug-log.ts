/**
 * Combat narration debug log store.
 *
 * Keeps the complete raw context sent to the LLM and the raw / processed
 * output of every generation attempt in memory (current page session only).
 * Only populated while the debug window option is enabled.
 */

export type CombatDebugStatus =
  | 'streaming'
  | 'success'
  | 'error'
  | 'aborted'
  | 'empty'
  | 'postprocess_error';

export type NarrativeMode = 'combat' | 'scene';

/** A single raw message exactly as sent to the LLM. */
export interface CombatDebugMessage {
  role: string;
  content: string;
}

/** Request parameters shown in the debug window metadata block. */
export interface CombatDebugParams {
  generationMode?: string;
  historyWindowTurns?: number;
  temperature?: number;
  maxTokens?: number;
  thinkingEffort?: string;
}

/** One generation attempt (initial or regenerate) for one narrative turn. */
export interface CombatDebugRecord {
  /** Monotonic record id within this page session. */
  id: number;
  /** Attempt number for this turn (1 = initial, 2+ = regenerate). */
  attempt: number;
  /** Narrative mode that produced this request. */
  mode: NarrativeMode;
  combatId: string;
  turnIndex: number;
  isRegenerate: boolean;
  persistenceMode: string;
  startedAt: number;
  finishedAt: number | null;
  model: string;
  params: CombatDebugParams;
  /** Exact messages array passed to LLMClient.chatStream (system + history + current). */
  messages: CombatDebugMessage[];
  status: CombatDebugStatus;
  /** Full raw text returned by the LLM (before post-processing). */
  rawOutput: string;
  /** Full reasoning / chain-of-thought text, if any. */
  reasoning: string;
  /** Text after post-processing regex, if the attempt succeeded. */
  processedOutput: string | null;
  errorMessage: string | null;
  errorDetail: string | null;
}

export interface CombatDebugRecordInit {
  mode?: NarrativeMode;
  combatId: string;
  turnIndex: number;
  isRegenerate: boolean;
  persistenceMode: string;
  model: string;
  params: CombatDebugParams;
  messages: CombatDebugMessage[];
}

const MAX_RECORDS = 200;

/** In-memory debug record store with a simple change subscription. */
export class CombatDebugStore {
  private _records: CombatDebugRecord[] = [];
  private _nextId = 1;
  private _attemptByTurn = new Map<string, number>();
  private _listeners = new Set<() => void>();

  get records(): readonly CombatDebugRecord[] {
    return this._records;
  }

  get latest(): CombatDebugRecord | null {
    return this._records.length ? this._records[this._records.length - 1] : null;
  }

  subscribe(listener: () => void): () => void {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  private _notify(): void {
    for (const listener of this._listeners) {
      try {
        listener();
      } catch {
        // A UI listener must never break narration.
      }
    }
  }

  /** Record the beginning of a generation attempt (status = streaming). */
  begin(init: CombatDebugRecordInit): CombatDebugRecord {
    const sessionKey = {
      combat: 'combat',
      scene: 'scene',
    }[init.mode ?? 'combat'];
    const key = `${sessionKey}:${init.combatId}:${init.turnIndex}`;
    const attempt = (this._attemptByTurn.get(key) ?? 0) + 1;
    this._attemptByTurn.set(key, attempt);

    const record: CombatDebugRecord = {
      id: this._nextId++,
      attempt,
      mode: init.mode ?? 'combat',
      combatId: init.combatId,
      turnIndex: init.turnIndex,
      isRegenerate: init.isRegenerate,
      persistenceMode: init.persistenceMode,
      startedAt: Date.now(),
      finishedAt: null,
      model: init.model,
      params: { ...init.params },
      messages: init.messages.map((m) => ({ role: m.role, content: m.content })),
      status: 'streaming',
      rawOutput: '',
      reasoning: '',
      processedOutput: null,
      errorMessage: null,
      errorDetail: null,
    };

    this._records.push(record);
    if (this._records.length > MAX_RECORDS) {
      this._records.splice(0, this._records.length - MAX_RECORDS);
    }
    this._notify();
    return record;
  }

  /** Patch a record (no-op when null / missing). */
  update(record: CombatDebugRecord | null | undefined, patch: Partial<CombatDebugRecord>): void {
    if (!record || !this._records.includes(record)) return;
    Object.assign(record, patch);
    this._notify();
  }

  /** Clear all records and attempt counters. */
  clear(): void {
    this._records = [];
    this._attemptByTurn.clear();
    this._notify();
  }
}