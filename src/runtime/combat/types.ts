/**
 * Combat Narrator — shared type definitions.
 *
 * Defines the State Snapshot structure (§3.2) and Mechanism Event types (§3.3)
 * used by state collection, event extraction, and prompt rendering.
 */

// ── Mechanism Event (§3.3) ─────────────────────────────────
// 液体类型（与游戏中一致）
export type LiquidType = 'semen' | 'goo' | 'nectar';

// 身体部位液体覆盖状态
export type BodyLiquidSnapshot = Partial<Record<LiquidType, number>>;

/** One internal body part tracked by the BodyLiquidPersistence mod. */
export interface BodyLiquidPersistencePartSnapshot {
  /** Current canonical mL stored in this part. */
  ml: number;
  /** Configured capacity in mL (5 points = capacityMl). */
  capacityMl: number;
  /** Projected vanilla point stage: 0 (empty) or 1–5. */
  stage: number;
  /** Effective decay rate at the current stage, in mL/hour (0 when empty). */
  currentDecayMlPerHour: number;
  /** Canonical mL per liquid type (only positive amounts). */
  liquids: Partial<Record<LiquidType, number>>;
  /** Cumulative received mL recorded by the mod for this part. */
  receivedMl: number;
}

/**
 * Structured internal-liquid state read from the optional
 * BodyLiquidPersistence mod. Null when that mod is not active.
 */
export interface BodyLiquidPersistenceSnapshot {
  active: boolean;
  totalInternalMl: number;
  baseDecayMlPerHour: number;
  /** Stage multipliers keyed by projected stage '1'..'5'. */
  decayPointMultipliers: Record<string, number>;
  /** Internal parts tracked by the mod (vagina / anus / mouth). */
  parts: Record<string, BodyLiquidPersistencePartSnapshot>;
}

/** A single normalized mechanism event extracted from intent + delta. */
export interface MechanismEvent {
  /** Hierarchical type, e.g. "milestone.virginity_loss", "contact.hand_engage". */
  eventType: string;
  /** Actor: -1 = player, 0–5 = NPC slot, null = system. */
  actorSlot: number | null;
  /** Target: -1 = player, 0–5 = NPC slot, null = N/A. */
  targetSlot: number | null;
  /** Relevant intent signals (e.g. action variable values). */
  intent: Record<string, any>;
  /** Key state changes that evidence this event. */
  delta: Record<string, any>;
  /** Outcome classification. */
  outcome: 'success' | 'fail' | 'refused' | 'hit' | 'miss' | 'observed';
  /** Field names that triggered the rule. */
  evidence: string[];
  /** Trigger source description. */
  provenance: string;
  /** Sort priority (lower = higher priority). 1=milestone, 2=control, …, 9=name_switch. */
  priority: number;
}

/** Player action intent snapshot — captured from combat action variables. */
export interface IntentSnapshot {
  leftaction: string | number;
  rightaction: string | number;
  mouthaction: string | number;
  feetaction: string | number;
  penisaction: string | number;
  vaginaaction: string | number;
  anusaction: string | number;
  chestaction: string | number;
  thighaction: string | number;
  askAction: string | number;
  mockaction: string | number;
  /** Player-targeted NPC slots. */
  mouthtarget: number | string;
  lefttarget: number | string;
  righttarget: number | string;
  feettarget: number | string;
  penistarget: number | string;
  vaginatarget: number | string;
  anustarget: number | string;
  chesttarget: number | string;
  thightarget: number | string;
  /** Second partner slot for double penetration. */
  vaginadoubletarget: number | string;
  anusdoubletarget: number | string;
}

/** State delta between two consecutive snapshots. */
export interface DeltaSnapshot {
  // ── Numeric deltas ──
  arousalDelta: number;
  painDelta: number;
  stressDelta: number;
  traumaDelta: number;
  controlDelta: number;
  // ── Enemy aggregate deltas ──
  enemyHealthDelta: number;
  enemyArousalDelta: number;
  enemyAngerDelta: number;
  enemyTrustDelta: number;
  /** Increase of `$enemywounded` this turn (an enemy was wounded). */
  enemyWoundedDelta: number;
  /** Increase of `$enemyejaculated` this turn (an enemy ejaculated). */
  enemyEjaculatedDelta: number;
  // ── Body-part changes ──
  bodyUseChanges: FieldChange[];
  bodyStateChanges: FieldChange[];
  // ── Virginity losses (true → non-true) ──
  playerVirginityLost: string[];
  npcVirginityLost: { npcSlot: number; type: string }[];
  // ── Clothing changes ──
  clothingChanges: ClothingChange[];
  // ── NPC body-targeting changes ──
  npcBodyChanges: { npcSlot: number; field: string; from: any; to: any }[];
  // ── Position change ──
  positionChange: { from: string; to: string } | null;
  // ── Consensual change ──
  consensualChange: { from: boolean; to: boolean } | null;
  // ── Orgasm signals ──
  /** True when `orgasmCount` increased this turn (primary signal). */
  playerOrgasmTriggered: boolean;
  /** How many orgasms occurred this turn (usually 1, can be >1 in edge cases). */
  orgasmCountDelta: number;
  // ── Enemy climax / ejaculation signals ──
  /**
   * NPC slots whose `orgasms` counter increased this passage.
   * Multi-orgasm enemies (`maxOrgasms > 1`) climax here mid-fight while
   * combat continues (`setupMidOrgasm`).
   */
  npcOrgasmIncrements: { npcSlot: number; from: number; to: number; maxOrgasms: number | null }[];
  /** `$ejaculatingMid` was set on this passage (mid-fight climax; combat continues). */
  midOrgasmTriggered: boolean;
  /**
   * Player statistics (`state.stats`) whose value changed this passage.
   * Used to detect enemy ejaculation: DoL's `<<ejaculation>>` widget bumps
   * `$ejacstat` + one or more `*ejacstat` location counters.
   */
  statChanges: FieldChange[];
  /** Body-liquid amount changes on the player this passage. */
  bodyLiquidChanges: { part: string; liquid: LiquidType; from: number; to: number }[];
  // ── NPC display-name changes (for name_alias_switch) ──
  nameChanges: { npcSlot: number; from: string; to: string }[];
}

/** A single field change record. */
export interface FieldChange {
  field: string;
  from: any;
  to: any;
}

/** A clothing slot change record. */
export interface ClothingChange {
  slot: string;
  field: string;
  from: any;
  to: any;
}

/** Full extraction context passed to the normalizer. */
export interface ExtractionContext {
  intent: IntentSnapshot;
  delta: DeltaSnapshot;
  prevState: StateSnapshot;
  currState: StateSnapshot;
}

// ── State Snapshot (§3.2) ──────────────────────────────────

/** World context at time of snapshot. */
export interface WorldSnapshot {
  /** Primary location set by the current scene (e.g. "school", "park"). */
  location: string;
  /** Current passage name — always accurate, gives fine-grained context. */
  passage: string;
  dayState: string;       // dawn / day / dusk / night
  hour: number;
  weather: string;
  season: string;
  outside: boolean;
  /** Game time timestamp in seconds (for calculating elapsed time from recorded event timestamps). */
  gameTimeStamp: number;
}

/** Player anatomy / stable physical traits. */
export interface PlayerAnatomySnapshot {
  /** Physical sex code ($player.sex: "m" | "f" | "h"). */
  sex: string;
  /** Body gender presentation code ($player.gender_body). */
  genderBody: string;
  hasPenis: boolean;
  hasVagina: boolean;
  hasBalls: boolean;
  /** Raw penis size (-2..4); only meaningful when `hasPenis` is true. */
  penisSize: number;
  /** Raw breast size (0..12). */
  breastSize: number;
  /** Raw bottom size (0..8). */
  bottomSize: number;
  /** Raw balls size (0..4). */
  ballsSize: number;
  /** Whether the player currently wears a condom ($player.condom). */
  condom: boolean;
}

/** Natural lubrication / wetness per body part (0–120). */
export interface PlayerWetnessSnapshot {
  vagina: number | null;
  penis: number | null;
  anus: number | null;
}

/** Pregnancy awareness-gated summary for the player. */
export interface PlayerPregnancySnapshot {
  /** Whether the player is actually carrying an active pregnancy. */
  active: boolean;
  /** Whether the player character is aware of the pregnancy. */
  aware: boolean;
  /** Gestation progress percentage (0–100); only populated when active && aware. */
  progressPercent: number | null;
  /** Days until the due date; only populated when active && aware. */
  daysUntilDue: number | null;
}

/**
 * Physiological / menstrual cycle summary from DoL's fertility cycle system.
 *
 * Phase is a derived, stable English key:
 * disabled | inactive | menstrual | follicular | fertile | ovulation |
 * luteal | pregnant | recovering | unknown
 */
export interface PlayerCycleSnapshot {
  /** Whether the fertility cycle system is enabled ($settings.fertilityCycleEnabled). */
  enabled: boolean;
  /** Whether the menstruation cycle is active for this body. */
  running: boolean;
  /** Raw DoL cycle state ($sexStats.vagina.menstruation.currentState). */
  state: string;
  /** Derived cycle phase (see interface doc). */
  phase: string;
  /** Current day within the cycle (0-based; DoL advances in 0.5-day ticks). */
  currentDay: number | null;
  /** Total length of the current cycle in days. */
  currentDaysMax: number | null;
  /** Whether today falls inside the fertile window (from DoL cycle stages). */
  fertileWindow: boolean;
  /** In-game fertility risk label today (very safe / safe / somewhat safe / risky / dangerous). */
  pregnancyRisk: string | null;
  /** Post-pregnancy recovery stage (0–4) while currentState is "recovering". */
  recoveryStage: number | null;
  /** Remaining recovery time in days while currentState is "recovering". */
  recoveryDaysLeft: number | null;
  /** Pregnancy status with awareness gating. */
  pregnancy: PlayerPregnancySnapshot;
}

/** Penetration pain per body part (0–6). */
export interface PlayerPenetrationPainSnapshot {
  vaginal: number;
  anal: number;
  penis: number;
}

/** Coarse insertion phase derived from DoL `*state` strings. */
export type InsertionPhase = 'inserted' | 'at_entrance' | 'imminent' | 'contact' | 'none';

/** Derived insertion state for one body part (see state-collector). */
export interface PlayerInsertionEntry {
  phase: InsertionPhase;
  /** Normalized raw DoL `*state` token ('' when unset/none). */
  state: string;
  /** Normalized raw DoL `*use` token ('' when unset/none). */
  use: string;
}

/** Authoritative current insertion status for player orifices/penis. */
export interface PlayerInsertionSnapshot {
  mouth: PlayerInsertionEntry;
  vagina: PlayerInsertionEntry;
  anus: PlayerInsertionEntry;
  penis: PlayerInsertionEntry;
}

/** Player combat-relevant state. */
export interface PlayerSnapshot {
  gender: string;
  arousal: number;
  arousalMax: number;
  pain: number;
  /** Raw DoL pain-overwhelm latch: `0` means overwhelmed, `null` means unset/undefined. */
  willpowerpain: number | null;
  stress: number;
  stressMax: number;
  trauma: number;
  traumaMax: number;
  control: number;
  controlMax: number;
  submissive: number;
  /** Willpower pool ($willpower / $willpowermax). */
  willpower: number;
  willpowerMax: number;
  /** Physique pool ($physique / $physiquemax). */
  physique: number;
  physiqueMax: number;
  /** In-combat orgasm counter (0–25). Sourced from `$orgasmcount`. */
  orgasmCount: number;
  /** Body-part occupation map (e.g. mouthuse → "penis"). */
  bodyUse: Record<string, string | number>;
  /** Body-part detailed state (e.g. vaginastate → "penetrated"). */
  bodyState: Record<string, string | number>;
  /** Derived insertion status — only `phase === 'inserted'` means actually inside. */
  insertion: PlayerInsertionSnapshot;
  /**
   * Extra body status flags not covered by bodyUse/bodyState:
   * head/front/back/chest restraint & swarm coverage, nipple states,
   * arm grip states, bound-carry flags, clothing struggle flags, neck use.
   */
  bodyStatus: Record<string, string | number>;
  /** Bruise severity per body part (only entries > 0). */
  bruises: Record<string, number>;
  /** Natural wetness per part (0–120), `null` when the part does not exist. */
  wetness: PlayerWetnessSnapshot;
  /** Penetration pain per part (0–6). */
  penetrationPain: PlayerPenetrationPainSnapshot;
  /** Virginity map (true = still virgin). */
  virginity: Record<string, boolean>;
  /** Physical anatomy / body traits. */
  anatomy: PlayerAnatomySnapshot;
  /** Menstrual / fertility cycle and pregnancy summary. */
  cycle: PlayerCycleSnapshot;

  bodyLiquid: Record<string, BodyLiquidSnapshot>;
  /** Optional BodyLiquidPersistence mod state (mL-canonical internal liquids). */
  bodyLiquidPersistence: BodyLiquidPersistenceSnapshot | null;
  /** Active status effects relevant to combat. */
  effects: {
    dissociation: number;
    trance: number;
    possessed: boolean;
    drunk: number;
    drugged: number;
    hypnotised: number;
    medicated: number;
    hallucinogen: number;
    orgasmCooldown: number;
    panicViolence: number;
    panicParalysis: number;
  };
}

/**
 * Persistent relationship data for named NPCs (§3.2.3).
 *
 * Sourced from `C.npc[name]` / `$NPCName[idx]` — the long-lived NPC
 * record that persists across saves, NOT the combat-local `$NPCList` copy.
 * Only populated when the combat NPC slot maps to a named NPC via `$npcrow`.
 */
export interface NamedNpcContext {
  /** Canonical NPC name (e.g. "Robin", "Sydney", "Whitney"). */
  npcName: string;
  /** Persistent love/affection value towards the player. */
  love: number;
  /** Persistent lust value towards the player. */
  lust: number;
  /** Persistent dominance value. */
  dom: number;
  /** Persistent rage/anger value towards the player. */
  rage: number;
  /** Whether this NPC is a love interest (in `setup.loveInterestNpc`). */
  isLoveInterest: boolean;
  /** Localised relationship alias (e.g. "爱人", "男友"), resolved from `setup.loveAlias`. */
  loveAlias: string;
}

/** Single NPC in the combat encounter — Entity Anchor (§3.2.1). */
export interface NpcSnapshot {
  npcSlot: number;
  displayNameCurrent: string;
  displayNameInitial: string;
  displayNamePrev: string;
  aliasHint: string | null;
  rawIdentity: {
    fullDescription: string;
    description: string;
    role: string;
    nameKnown: boolean;
    pronoun: string;
    gender: string;
    type: string;
    /** Whether this NPC is a monster rather than a normal human/beast. */
    monster: boolean;
    /** Whether this NPC is a teen (game flag `teen`). */
    teen: boolean;
    /** Whether this NPC is wearing a strap-on. */
    strapon: boolean;
  };
  /** NPC body-part targeting. */
  body: {
    lefthand: string | number;
    righthand: string | number;
    mouth: string | number;
    penis: string | number;
    vagina: string | number;
    chest: string | number;
  };
  health: number;
  healthMax: number;
  arousal: number;
  trust: number;
  stance: string;
  insecurity: string;
  penisSize: number;
  active: boolean;
  /** NPC encounter state (e.g. "pursuit", "attack", "stalk"), empty when unset. */
  state: string;
  /** Pursuit distance (null when the game does not expose one). */
  distance: number | null;
  /** Chastity devices worn by the NPC, per body part (empty when none). */
  chastity: Record<string, string>;
  /** Condom status (null when the NPC has no condom record). */
  condom: { worn: boolean; willUse: boolean } | null;
  /** Orgasms reached by this NPC in this encounter. */
  orgasms: number;
  /** Max orgasms this NPC can reach (null when unset). */
  maxOrgasms: number | null;
  /** NPC worn clothing per slot (naked slots omitted). */
  clothes: { slot: string; name: string; integrity: number }[];
  /** NPC virginity map (true = still virgin). */
  virginity: Record<string, boolean>;
  /**
   * Persistent relationship context for named NPCs (§3.2.3).
   * `null` for generic (randomly generated) NPCs.
   */
  namedNpcContext: NamedNpcContext | null;
}

/** Combat meta-state. */
export interface CombatSnapshot {
  turnIndex: number;
  position: string;
  consensual: boolean;
  enemyType: string;
  enemyCount: number;
  enemyHealth: number;
  enemyHealthMax: number;
  enemyArousal: number;
  enemyArousalMax: number;
  enemyAnger: number;
  enemyAngerMax: number;
  enemyTrust: number;
  /** Enemy strength budget ($enemystrength). */
  enemyStrength: number;
  /** How many times enemies have been wounded this encounter ($enemywounded). */
  enemyWounded: number;
  /** How many times enemies have ejaculated this encounter ($enemyejaculated). */
  enemyEjaculated: number;
  /** Combat type ($combattype, e.g. "gang", "train"; "0" when unset). */
  combatType: string;
  /** Combat goal ($combatgoal, e.g. "strip", "confront"). */
  combatGoal: string;
  /** Whether any enemy is a monster ($monster). */
  monster: boolean;
  /** Whether the partner is submissive ($npcSub). */
  npcSub: boolean;
  /** Index of the currently active enemy in a train/pursuit ($active_enemy). */
  activeEnemy: number;
  /** Glory hole scene ($gloryhole). */
  gloryhole: boolean;
  /** Wall type when position is "wall" ($walltype). */
  wallType: string;
  /** Whether the encounter has entered its finishing phase ($finish). */
  finish: boolean;
  /**
   * True when this snapshot belongs to the closing passage after combat has
   * ended (DoL `<<endcombat>>` already ran: `$combat` is 0).
   */
  finale: boolean;
  /**
   * On a finale snapshot: where the enemy climax/ejaculation happened.
   * - `this_passage`  — the closing passage itself executed `<<ejaculation>>`
   * - `previous_turn` — the last active turn already narrated the climax
   * - `none`          — combat ended without an enemy climax (defeat / escape)
   * - `null`          — not a finale snapshot
   */
  finaleClimax: 'this_passage' | 'previous_turn' | 'none' | null;
  /**
   * True when `$ejaculatingMid` is set: a multi-orgasm enemy climaxed
   * mid-fight and combat continues (arousal was halved by `setupMidOrgasm`).
   */
  midOrgasm: boolean;
  // ── Environment / hazards ──
  /** Audience size ($audience). */
  audience: number;
  audienceArousal: number;
  audienceExcitement: number;
  underwater: boolean;
  oxygen: number;
  oxygenMax: number;
  suffocating: boolean;
  /** Active / max tentacles ($tentacles.active / $tentacles.max). */
  tentacleActive: number;
  tentacleMax: number;
  /** Vore progression state (0 when not swallowed). */
  voreStage: number;
  voreCreature: number | string;
  voreStrength: number;
  voreStruggle: number;
  swallowed: boolean;
}

/** Clothing item state (per-slot). */
export interface ClothingSlotSnapshot {
  slot: string;
  name: string;
  integrity: number;
  integrityMax: number;
  state: string | number;
  exposed: number;
  vaginaExposed: number;
  anusExposed: number;
  /** Wetness amount for this layer if the game exposes one (0 otherwise). */
  wet: number;
  /** Wetness visual stage (0–3) for this layer if available. */
  wetStage: number;
}

/** Full State Snapshot — §3.2 aggregate. */
export interface StateSnapshot {
  world: WorldSnapshot;
  player: PlayerSnapshot;
  npcs: NpcSnapshot[];
  combat: CombatSnapshot;
  clothing: ClothingSlotSnapshot[];
  /** Raw player statistics snapshot (session-accumulated counts). */
  stats: Record<string, number | undefined>;
}

// ── Entity Anchor Tracking ──────────────────────────────────

/** Per-combat tracking data for NPC display-name continuity. */
export interface EntityAnchorState {
  /** First-seen display name this combat. */
  initialNames: Map<number, string>;
  /** Previous-turn display name. */
  prevNames: Map<number, string>;
  /** Set of (slot, oldName→newName) pairs already hinted once. */
  hintedSwitches: Set<string>;
}
