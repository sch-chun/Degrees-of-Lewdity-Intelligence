/**
 * StateCollector — collects the State Snapshot (§3.2) from live game state.
 *
 * Reads SugarCube story variables, Time/Weather singletons, and the
 * combat JS object to produce a structured, read-only snapshot of the
 * current combat round context.
 *
 * All reads are wrapped in safeRead() to tolerate missing fields.
 */
import { Logger } from '../../utils/logger.js';
import { safeRead, getV, getC, getSetup, getTime, getWeather, resolveLoveAlias } from '../access.js';
import { getAllStatKeys } from '../semantics/player-stats.js';
import { collectPlayerCycle } from '../semantics/cycle.js';
import type {
  StateSnapshot,
  WorldSnapshot,
  PlayerSnapshot,
  PlayerInsertionSnapshot,
  InsertionPhase,
  NpcSnapshot,
  NamedNpcContext,
  CombatSnapshot,
  ClothingSlotSnapshot,
  EntityAnchorState,
  BodyLiquidSnapshot,
  BodyLiquidPersistencePartSnapshot,
  BodyLiquidPersistenceSnapshot,
} from './types.js';

const logger = new Logger('Combat/StateCollector');

// Clothing slots to scan (matches setup.clothes_all_slots).
const CLOTHING_SLOTS = [
  'over_upper', 'over_lower', 'upper', 'lower',
  'under_upper', 'under_lower', 'over_head', 'head',
  'face', 'neck', 'hands', 'handheld', 'legs', 'feet', 'genitals',
] as const;

// Body-part "*use" variables to snapshot.
// `bottomuse` (buttocks contact) and `neckuse` (throat/neck hold) were
// previously missing even though the game treats them as first-class
// body-part occupations.
const BODY_USE_KEYS = [
  'mouthuse', 'penisuse', 'vaginause', 'anususe',
  'chestuse', 'thighuse', 'feetuse', 'bottomuse', 'neckuse',
] as const;

// Body-part "*state" variables to snapshot.
const BODY_STATE_KEYS = [
  'mouthstate', 'penisstate', 'vaginastate', 'anusstate',
  'cheststate', 'feetstate',
] as const;

// Extra body status flags that do not fit bodyUse/bodyState.
//   head                       → "grappled" / "bound" (head restraint)
//   front / back / chest       → "covered" (swarm covering)
//   leftnipple / rightnipple   → "tentaclesuck" etc.
//   leftarmstate / rightarmstate → grip state during tentacle/swarm struggle
//   leftboundcarry / rightboundcarry → 1 when arm is bound while carried
//   *struggle                  → 1 after a failed clothing-struggle roll
const BODY_STATUS_KEYS = [
  'head', 'front', 'back', 'chest',
  'leftnipple', 'rightnipple',
  'leftarmstate', 'rightarmstate',
  'leftboundcarry', 'rightboundcarry',
  'upperstruggle', 'lowerstruggle', 'underlowerstruggle',
] as const;

// Bruise counters (only non-zero entries are retained).
const BRUISE_KEYS = [
  'facebruise', 'chestbruise', 'tummybruise', 'vaginabruise', 'penisbruise',
  'anusbruise', 'bottombruise', 'thighbruise', 'leftarmbruise',
  'rightarmbruise', 'neckbruise',
] as const;

// Clothing-layer wetness variables: slot → [wetAmount, wetStage].
const CLOTHING_WET_KEYS: Partial<Record<string, readonly [string, string]>> = {
  over_upper: ['overupperwet', 'overupperwetstage'],
  over_lower: ['overlowerwet', 'overlowerwetstage'],
  upper: ['upperwet', 'upperwetstage'],
  lower: ['lowerwet', 'lowerwetstage'],
  under_upper: ['underupperwet', 'underupperwetstage'],
  under_lower: ['underlowerwet', 'underlowerwetstage'],
};

// Virginity sub-keys on `$player.virginity`.
const VIRGINITY_KEYS = [
  'vaginal', 'penile', 'anal', 'oral', 'kiss', 'handholding', 'temple',
] as const;

const BODY_LIQUID_PARTS = [
  'neck', 'rightarm', 'leftarm', 'thigh', 'bottom', 'tummy', 'chest',
  'face', 'hair', 'feet', 'vaginaoutside', 'vagina', 'penis', 'anus', 'mouth',
] as const;

/** Max NPC slots in DoL combat (0–5). */
const MAX_NPC_SLOTS = 6;

/** Options for {@link collectStateSnapshot}. */
export interface CollectSnapshotOptions {
  /**
   * Previous combat-turn snapshot used to collect the closing ("finale")
   * passage after `<<endcombat>>` ran.
   *
   * DoL clears `$combat`, `$NPCList`, `$enemytype`, `$enemyno`, ... before
   * `:passageend` of the closing passage (`Molestation Ejaculation`, `Xxx
   * Finish`), yet that passage is exactly where `<<ejaculation>>` happened:
   * player body liquids / stats / clothing are post-climax live state, while
   * NPC list and combat identity are inherited from the last active turn.
   *
   * Passing this option also allows collection while `$combat !== 1`.
   */
  postCombatFrom?: StateSnapshot | null;
  /**
   * Allow collecting a snapshot outside combat (scene narration mode).
   * Combat fields are filled with their neutral/default values.
   */
  allowNonCombat?: boolean;
}

/**
 * Collect a full State Snapshot from the live game state.
 *
 * @param anchorState  Entity Anchor tracking — mutated to update
 *                     initial/prev names and alias hints.
 * @param turnIndex    Current (mod-tracked) turn number.
 * @param options      Optional post-combat collection settings.
 */
export function collectStateSnapshot(
  anchorState: EntityAnchorState,
  turnIndex: number,
  options: CollectSnapshotOptions = {},
): StateSnapshot | null {
  const V = getV();
  if (!V) {
    logger.warn('SugarCube state not available — cannot collect snapshot');
    return null;
  }

  const postCombatFrom = options.postCombatFrom ?? null;
  const combatActive = safeRead(() => V.combat, 0) === 1;

  // Only collect when combat is active — unless we are collecting the
  // closing passage's post-combat state or scene narration requested an
  // out-of-combat snapshot.
  if (!combatActive && !postCombatFrom && !options.allowNonCombat) {
    logger.info('Not in combat — skipping snapshot');
    return null;
  }

  const world = collectWorld(V);
  const player = collectPlayer(V);

  let combat: CombatSnapshot;
  let npcs: NpcSnapshot[];
  if (postCombatFrom) {
    npcs = postCombatFrom.npcs;
    combat = {
      ...postCombatFrom.combat,
      turnIndex,
      finale: true,
      finaleClimax: null,
      finish: false,
      midOrgasm: false,
      // $enemyarousal / $enemyarousalmax survive endcombat — prefer live values.
      enemyArousal: optionalNumber(safeRead(() => V.enemyarousal, null)) ?? postCombatFrom.combat.enemyArousal,
      enemyArousalMax: optionalNumber(safeRead(() => V.enemyarousalmax, null)) ?? postCombatFrom.combat.enemyArousalMax,
    };
  } else {
    combat = collectCombat(V, turnIndex);
    npcs = collectNpcs(V, anchorState);
  }

  const clothing = collectClothing(V);
  const stats = collectStats(V);

  logger.info(`Snapshot collected — turn ${turnIndex}, ${npcs.length} NPC(s)${combat.finale ? ' (finale)' : ''}`);

  return { world, player, npcs, combat, clothing, stats };
}

// ── World ──────────────────────────────────────────────────

function collectWorld(V: Record<string, any>): WorldSnapshot {
  const T = getTime();
  const W = getWeather();
  return {
    location: safeRead(() => V.location, 'unknown'),
    passage: safeRead(() => (window as any)?.SugarCube?.State?.passage, 'unknown'),
    dayState: safeRead(() => T?.dayState, 'unknown'),
    hour: safeRead(() => T?.hour, 0),
    weather: safeRead(() => W?.name ?? V.weatherObj?.name, 'unknown'),
    season: safeRead(() => T?.season, 'unknown'),
    outside: safeRead(() => V.outside, false),
    gameTimeStamp: safeRead(() => V.timeStamp, 0),
  };
}

// ── Player ─────────────────────────────────────────────────

/** Read a numeric value, returning null when the variable is absent/non-numeric. */
function optionalNumber(value: any): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Coerce a value to a finite number, falling back when invalid. */
function finiteNumber(value: any, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** Normalize a DoL body-use/body-state token; returns '' for empty/none. */
function normalizeBodyToken(raw: any): string {
  if (raw === 0 || raw == null) return '';
  const value = String(raw).trim().toLowerCase();
  if (!value || value === '0' || value === 'none') return '';
  return value;
}

/**
 * Conservative insertion classification:
 * - explicit `*penetrated*` / tentacle states → inserted
 * - `entrance` / `imminent` → pre-penetration (NOT inserted)
 * - rubbing/kissing/contact-only states, or `*use` alone → contact only
 * - a few DoL activity states imply actual insertion per orifice
 *   (mouth: penis / tentacle; vagina: otherhand; penis: othervagina/otheranus/othermouth)
 */
function classifyInsertionPhase(part: string, stateRaw: any, useRaw: any): InsertionPhase {
  const state = normalizeBodyToken(stateRaw);
  const use = normalizeBodyToken(useRaw);
  if (!state) return use ? 'contact' : 'none';
  if (state.includes('entrance')) return 'at_entrance';
  if (state.includes('imminent')) return 'imminent';
  if (state.includes('penetrated') || state.includes('penetrating')) return 'inserted';
  if (state === 'tentacle' || state === 'tentacledeep') return 'inserted';

  if (
    state.includes('rub') ||
    state.includes('kiss') ||
    state.includes('thigh') ||
    state.includes('cheek') ||
    state.includes('feet') ||
    state.includes('breast') ||
    state.includes('nipple') ||
    state.includes('clit') ||
    state.includes('stroker') ||
    state.includes('struggle')
  ) {
    return 'contact';
  }

  if (part === 'mouth' && state === 'penis') return 'inserted';
  if (part === 'vagina' && state === 'otherhand') return 'inserted';
  if (part === 'anus' && state === 'otherhand') return 'inserted';
  if (part === 'penis' && (state === 'othervagina' || state === 'otheranus' || state === 'othermouth')) {
    return 'inserted';
  }
  return 'contact';
}

function collectInsertionStatus(
  bodyState: Record<string, string | number>,
  bodyUse: Record<string, string | number>,
): PlayerInsertionSnapshot {
  const parts: Array<['mouth' | 'vagina' | 'anus' | 'penis', string, string]> = [
    ['mouth', 'mouthstate', 'mouthuse'],
    ['vagina', 'vaginastate', 'vaginause'],
    ['anus', 'anusstate', 'anususe'],
    ['penis', 'penisstate', 'penisuse'],
  ];
  const result = {} as PlayerInsertionSnapshot;
  for (const [part, stateKey, useKey] of parts) {
    result[part] = {
      phase: classifyInsertionPhase(part, bodyState[stateKey], bodyUse[useKey]),
      state: normalizeBodyToken(bodyState[stateKey]),
      use: normalizeBodyToken(bodyUse[useKey]),
    };
  }
  return result;
}

function collectPlayer(V: Record<string, any>): PlayerSnapshot {
  const P: Record<string, any> = safeRead(() => V.player ?? {}, {});

  // Body use map
  const bodyUse: Record<string, string | number> = {};
  for (const key of BODY_USE_KEYS) {
    bodyUse[key] = safeRead(() => V[key], 0);
  }
  // Add arm/leg state
  bodyUse.leftarm = safeRead(() => V.leftarm, 0);
  bodyUse.rightarm = safeRead(() => V.rightarm, 0);
  bodyUse.leftleg = safeRead(() => V.leftleg, 0);
  bodyUse.rightleg = safeRead(() => V.rightleg, 0);

  // Body state map
  const bodyState: Record<string, string | number> = {};
  for (const key of BODY_STATE_KEYS) {
    bodyState[key] = safeRead(() => V[key], 0);
  }

  // Extra body status flags
  const bodyStatus: Record<string, string | number> = {};
  for (const key of BODY_STATUS_KEYS) {
    bodyStatus[key] = safeRead(() => V[key], 0);
  }

  // Derived authoritative insertion status (never confuse bodyUse with insertion).
  const insertion = collectInsertionStatus(bodyState, bodyUse);

  // Bruises (only keep non-zero)
  const bruises: Record<string, number> = {};
  for (const key of BRUISE_KEYS) {
    const amount = safeRead(() => finiteNumber(V[key], 0), 0);
    if (amount > 0) bruises[key] = amount;
  }

  // Virginity map (true = still virgin)
  const virginity: Record<string, boolean> = {};
  for (const key of VIRGINITY_KEYS) {
    virginity[key] = safeRead(() => V.player?.virginity?.[key], false) === true;
  }

  // 采集身体液体
  const bodyLiquid: Record<string, BodyLiquidSnapshot> = {};
  for (const part of BODY_LIQUID_PARTS) {
    const liquidMap: BodyLiquidSnapshot = {};
    // 仅当该部位有液体对象时采集
    const partLiquid = safeRead(() => V.player?.bodyliquid?.[part], null);
    if (partLiquid && typeof partLiquid === 'object') {
      for (const liquid of ['semen', 'goo', 'nectar'] as const) {
        const amount = safeRead(() => partLiquid[liquid], 0);
        if (amount > 0) {
          liquidMap[liquid] = amount;
        }
      }
      if (Object.keys(liquidMap).length > 0) {
        bodyLiquid[part] = liquidMap;
      }
    }
  }

  // Player anatomy / stable physical traits
  const anatomy = {
    sex: String(safeRead(() => P.sex, 'unknown') || 'unknown'),
    genderBody: String(safeRead(() => P.gender_body, 'unknown') || 'unknown'),
    hasPenis: safeRead(() => P.penisExist === true, false),
    hasVagina: safeRead(() => P.vaginaExist === true, false),
    hasBalls: safeRead(() => P.ballsExist === true, false),
    penisSize: safeRead(() => finiteNumber(P.penissize ?? V.penissize, 0), 0),
    breastSize: safeRead(() => finiteNumber(P.breastsize ?? V.breastsize, 0), 0),
    bottomSize: safeRead(() => finiteNumber(P.bottomsize ?? V.bottomsize, 0), 0),
    ballsSize: safeRead(() => finiteNumber(P.ballssize ?? V.ballssize, 0), 0),
    condom: safeRead(() => !!P.condom, false),
  };

  return {
    gender: safeRead(() => V.player?.gender, 'unknown'),
    arousal: safeRead(() => V.arousal, 0),
    arousalMax: safeRead(() => V.arousalmax, 10000),
    pain: safeRead(() => V.pain, 0),
    willpowerpain: safeRead(() => V.willpowerpain, null),
    stress: safeRead(() => V.stress, 0),
    stressMax: safeRead(() => V.stressmax, 10000),
    trauma: safeRead(() => V.trauma, 0),
    traumaMax: safeRead(() => V.traumamax, 5000),
    control: safeRead(() => V.control, 1000),
    controlMax: safeRead(() => V.controlmax, 1000),
    submissive: safeRead(() => V.submissive, 1000),
    willpower: safeRead(() => V.willpower, 0),
    willpowerMax: safeRead(() => V.willpowermax, 1000),
    physique: safeRead(() => V.physique, 0),
    physiqueMax: safeRead(() => V.physiquemax, 20000),
    orgasmCount: safeRead(() => V.orgasmcount, 0),
    bodyUse,
    bodyState,
    insertion,
    bodyStatus,
    bruises,
    wetness: {
      vagina: optionalNumber(safeRead(() => V.vaginaWetness, null)),
      penis: optionalNumber(safeRead(() => V.penisWetness, null)),
      anus: optionalNumber(safeRead(() => V.anusWetness, null)),
    },
    penetrationPain: {
      vaginal: safeRead(() => V.vaginalPain, 0),
      anal: safeRead(() => V.analPain, 0),
      penis: safeRead(() => V.penisPain, 0),
    },
    virginity,
    anatomy,
    cycle: collectPlayerCycle(V),
    bodyLiquid,
    bodyLiquidPersistence: collectBodyLiquidPersistence(V),
    effects: {
      dissociation: safeRead(() => V.dissociation, 0),
      trance: safeRead(() => V.trance, 0),
      possessed: safeRead(() => V.possessed, false),
      drunk: safeRead(() => V.drunk, 0),
      drugged: safeRead(() => V.drugged, 0),
      hypnotised: safeRead(() => V.hypnotised, 0),
      medicated: safeRead(() => V.medicated, 0),
      hallucinogen: safeRead(() => V.hallucinogen, 0),
      orgasmCooldown: safeRead(() => V.orgasmdown, 0),
      panicViolence: safeRead(() => V.panicviolence, 0),
      panicParalysis: safeRead(() => V.panicparalysis, 0),
    },
  };
}

// ── BodyLiquidPersistence integration ──────────────────────

const BLP_INNER_PARTS = ['vagina', 'anus', 'mouth'] as const;
const BLP_DEFAULT_CAPACITIES: Record<string, number> = { vagina: 100, anus: 100, mouth: 50 };
const BLP_DEFAULT_MULTIPLIERS: Record<string, number> = { '5': 2.0, '4': 1.5, '3': 1.0, '2': 0.65, '1': 0.35 };

function collectBlpMultipliers(raw: any): Record<string, number> {
  const result: Record<string, number> = {};
  for (const key of ['5', '4', '3', '2', '1']) {
    const val = safeRead(() => Number(raw?.[key]), NaN);
    result[key] = Number.isFinite(val) && val > 0 ? val : BLP_DEFAULT_MULTIPLIERS[key];
  }
  return result;
}

function projectBlpStage(ml: number, capacityMl: number): number {
  if (!(ml > 0)) return 0;
  const perPoint = capacityMl / 5;
  if (!(perPoint > 0)) return 0;
  return Math.max(1, Math.min(5, Math.ceil((ml - 1e-7) / perPoint)));
}

/**
 * Read the optional BodyLiquidPersistence mod's canonical mL state.
 *
 * Prefers its public `getStats()` / `getCapacityMl()` API; falls back to
 * `V.__blpState` directly when only the saved state is present.
 * Returns null when the mod is not installed/active.
 */
function collectBodyLiquidPersistence(V: Record<string, any>): BodyLiquidPersistenceSnapshot | null {
  const win = window as any;
  const api = safeRead(() => win?.BodyLiquidPersistence, null);
  const blpState = safeRead(() => V.__blpState, null);
  if (!api && !blpState) return null;

  const stats = api && typeof api.getStats === 'function'
    ? safeRead(() => api.getStats(), null)
    : null;

  const baseDecayRaw = optionalNumber(safeRead(() => Number(stats?.decayMlPerHour), NaN))
    ?? optionalNumber(safeRead(() => Number(api?.getDecayMlPerHour?.()), NaN))
    ?? optionalNumber(safeRead(() => Number(win?.BodyLiquidPersistenceConfig?.decayMlPerHour), NaN))
    ?? 10;
  const baseDecay = Number.isFinite(baseDecayRaw) && baseDecayRaw > 0 ? baseDecayRaw : 10;

  const multRaw = safeRead(() => stats?.decayPointMultipliers, null)
    ?? (api && typeof api.getDecayPointMultipliers === 'function'
      ? safeRead(() => api.getDecayPointMultipliers(), null)
      : null)
    ?? safeRead(() => win?.BodyLiquidPersistenceConfig?.decayPointMultipliers, null);
  const multipliers = collectBlpMultipliers(multRaw);

  const parts: Record<string, BodyLiquidPersistencePartSnapshot> = {};
  let totalInternalMl = 0;

  for (const part of BLP_INNER_PARTS) {
    const statMillilitres = safeRead(() => stats?.mlPerLiquid?.[part], null);
    const stateMillilitres = safeRead(() => blpState?.ml?.[part], null);

    const liquids: Partial<Record<'semen' | 'goo' | 'nectar', number>> = {};
    let ml = 0;
    for (const liquid of ['semen', 'goo', 'nectar'] as const) {
      const fromStats = safeRead(() => Number(statMillilitres?.[liquid]), NaN);
      const fromState = safeRead(() => Number(stateMillilitres?.[liquid]), NaN);
      const amount = Number.isFinite(fromStats) && fromStats >= 0
        ? fromStats
        : (Number.isFinite(fromState) && fromState >= 0 ? fromState : 0);
      if (amount > 0.01) liquids[liquid] = amount;
      ml += amount;
    }

    const statTotal = optionalNumber(safeRead(() => Number(stats?.currentMlByPart?.[part]), NaN));
    if (statTotal !== null && statTotal >= 0) ml = statTotal;

    let capacityMl = optionalNumber(safeRead(() => Number(stats?.capacitiesMl?.[part]), NaN));
    if (capacityMl === null || capacityMl <= 0) {
      capacityMl = optionalNumber(safeRead(() => Number(api?.getCapacityMl?.(part)), NaN));
    }
    if (capacityMl === null || capacityMl <= 0) {
      const cfgCap = optionalNumber(safeRead(() => Number(win?.BodyLiquidPersistenceConfig?.capacityMl?.[part]), NaN));
      capacityMl = cfgCap !== null && cfgCap > 0 ? cfgCap : BLP_DEFAULT_CAPACITIES[part];
    }

    const stage = projectBlpStage(ml, capacityMl);
    const currentDecayMlPerHour = stage > 0 ? baseDecay * (multipliers[String(stage)] || 1) : 0;

    const receivedFromStats = optionalNumber(safeRead(() => Number(stats?.receivedMlByPart?.[part]), NaN));
    let receivedMl = receivedFromStats !== null && receivedFromStats >= 0 ? receivedFromStats : 0;
    if (receivedFromStats === null) {
      receivedMl = safeRead(() => {
        const rec = blpState?.stats?.receivedMl?.[part];
        if (!rec || typeof rec !== 'object') return 0;
        let sum = 0;
        for (const liquid of ['semen', 'goo', 'nectar'] as const) {
          const value = Number(rec[liquid]);
          if (Number.isFinite(value) && value > 0) sum += value;
        }
        return sum;
      }, 0);
    }

    parts[part] = {
      ml,
      capacityMl,
      stage,
      currentDecayMlPerHour,
      liquids,
      receivedMl,
    };
    totalInternalMl += ml;
  }

  return {
    active: true,
    totalInternalMl,
    baseDecayMlPerHour: baseDecay,
    decayPointMultipliers: multipliers,
    parts,
  };
}

// ── Combat meta ────────────────────────────────────────────

function collectCombat(V: Record<string, any>, turnIndex: number): CombatSnapshot {
  const tentacles = safeRead(() => V.tentacles, null);
  const tentacleActive = safeRead(() => finiteNumber(tentacles?.active, 0), 0);
  const tentacleMax = safeRead(() => finiteNumber(tentacles?.max, 0), 0);
  const voreCreatureRaw = safeRead(() => V.vorecreature, 0);

  return {
    turnIndex,
    position: safeRead(() => V.position, 'unknown'),
    consensual: safeRead(() => V.consensual, 0) === 1,
    enemyType: safeRead(() => V.enemytype, 'unknown'),
    enemyCount: safeRead(() => V.enemyno, 0),
    enemyHealth: safeRead(() => V.enemyhealth, 0),
    enemyHealthMax: safeRead(() => V.enemyhealthmax, 0),
    enemyArousal: safeRead(() => V.enemyarousal, 0),
    enemyArousalMax: safeRead(() => V.enemyarousalmax, 0),
    enemyAnger: safeRead(() => V.enemyanger, 0),
    enemyAngerMax: safeRead(() => V.enemyangermax, 0),
    enemyTrust: safeRead(() => V.enemytrust, 0),
    enemyStrength: safeRead(() => V.enemystrength, 0),
    enemyWounded: safeRead(() => V.enemywounded, 0),
    enemyEjaculated: safeRead(() => V.enemyejaculated, 0),
    combatType: String(safeRead(() => V.combattype, '') || ''),
    combatGoal: String(safeRead(() => V.combatgoal, '') || ''),
    monster: safeRead(() => V.monster === 1 || V.monster === true, false),
    npcSub: safeRead(() => !!V.npcSub, false),
    activeEnemy: safeRead(() => V.active_enemy, 0),
    gloryhole: safeRead(() => !!V.gloryhole, false),
    wallType: String(safeRead(() => V.walltype, '') || ''),
    finish: safeRead(() => !!V.finish, false),
    finale: false,
    finaleClimax: null,
    midOrgasm: safeRead(() => V.ejaculatingMid === true, false),
    audience: safeRead(() => finiteNumber(V.audience, 0), 0),
    audienceArousal: safeRead(() => finiteNumber(V.audiencearousal, 0), 0),
    audienceExcitement: safeRead(() => finiteNumber(V.audienceexcitement, 0), 0),
    underwater: safeRead(() => !!V.underwater, false),
    oxygen: safeRead(() => finiteNumber(V.oxygen, 0), 0),
    oxygenMax: safeRead(() => finiteNumber(V.oxygenmax, 0), 0),
    suffocating: safeRead(() => !!V.suffocating, false),
    tentacleActive,
    tentacleMax,
    voreStage: safeRead(() => finiteNumber(V.vorestage, 0), 0),
    voreCreature: typeof voreCreatureRaw === 'number' || typeof voreCreatureRaw === 'string'
      ? voreCreatureRaw
      : 0,
    voreStrength: safeRead(() => finiteNumber(V.vorestrength, 0), 0),
    voreStruggle: safeRead(() => finiteNumber(V.vorestruggle, 0), 0),
    swallowed: safeRead(() => !!V.swallowed, false),
  };
}

// ── NPCs + Entity Anchor ──────────────────────────────────

function collectNpcs(
  V: Record<string, any>,
  anchor: EntityAnchorState,
): NpcSnapshot[] {
  const npcList: any[] = safeRead(() => V.NPCList, []);
  const result: NpcSnapshot[] = [];

  const limit = Math.min(npcList.length, MAX_NPC_SLOTS);
  const activeSlots: number[] = [];
  for (let slot = 0; slot < limit; slot++) {
    const npc = npcList[slot];
    if (!npc) continue;
    if (safeRead(() => npc.active, null) === 'active') activeSlots.push(slot);
  }

  // DoL only tracks health/arousal/anger/trust pools at the combat level
  // (`$enemyhealth`, `$enemyarousal`, `$enemyanger`, `$enemytrust`).  When a
  // single NPC is active those pools belong to that NPC, so expose them on
  // the NPC entry too.  With multiple enemies the per-slot `enemy*N` vars only
  // exist for some beast setups and go stale — keep their raw value if any.
  const singleActiveSlot = activeSlots.length === 1 ? activeSlots[0] : -1;

  for (const slot of activeSlots) {
    const npc = npcList[slot];
    const displayName = computeDisplayName(V, npc, slot);

    // ── Entity Anchor tracking ──
    // First combat encounter for this slot → record initial name.
    if (!anchor.initialNames.has(slot)) {
      anchor.initialNames.set(slot, displayName);
    }

    const prevName = anchor.prevNames.get(slot) ?? displayName;
    let aliasHint: string | null = null;

    // Detect name change → inject alias_hint once.
    if (displayName !== prevName) {
      const switchKey = `${slot}:${prevName}->${displayName}`;
      if (!anchor.hintedSwitches.has(switchKey)) {
        aliasHint = `${prevName} -> ${displayName}`;
        anchor.hintedSwitches.add(switchKey);
      }
    }

    // Update prev for next turn.
    anchor.prevNames.set(slot, displayName);

    // ── Named NPC relationship context (§3.2.3) ──
    const namedNpcContext = collectNamedNpcContext(V, slot);

    const perSlotArousal = safeRead(() => V[`enemyarousal${slot + 1}`], undefined);
    const arousal = slot === singleActiveSlot
      ? safeRead(() => V.enemyarousal, 0)
      : (typeof perSlotArousal === 'number' ? perSlotArousal : 0);

    const perSlotTrust = safeRead(() => V[`enemytrust${slot + 1}`], undefined);
    const trust = slot === singleActiveSlot
      ? safeRead(() => V.enemytrust, safeRead(() => npc.trust, 0))
      : (typeof perSlotTrust === 'number'
          ? perSlotTrust
          : safeRead(() => npc.trust, 0));

    result.push({
      npcSlot: slot,
      displayNameCurrent: displayName,
      displayNameInitial: anchor.initialNames.get(slot) ?? displayName,
      displayNamePrev: prevName,
      aliasHint,
      rawIdentity: {
        fullDescription: safeRead(() => npc.fullDescription, ''),
        description: safeRead(() => npc.description, ''),
        role: safeRead(() => npc.role, 'normal'),
        nameKnown: safeRead(() => npc.name_known, 0) === 1,
        pronoun: safeRead(() => npc.pronoun, 'n'),
        gender: safeRead(() => npc.gender, 'unknown'),
        type: safeRead(() => npc.type, 'human'),
        monster: safeRead(() => npc.monster === 'monster', false),
        teen: safeRead(() => npc.teen === 1, false),
        strapon: safeRead(() => !!npc.strapon, false),
      },
      body: {
        lefthand: safeRead(() => npc.lefthand, 0),
        righthand: safeRead(() => npc.righthand, 0),
        mouth: safeRead(() => npc.mouth, 0),
        penis: safeRead(() => npc.penis, 0),
        vagina: safeRead(() => npc.vagina, 0),
        chest: safeRead(() => npc.chest, 0),
      },
      health: safeRead(() => npc.health, 0),
      healthMax: safeRead(() => npc.healthmax, 0),
      arousal,
      trust,
      stance: safeRead(() => npc.stance, ''),
      insecurity: safeRead(() => npc.insecurity, ''),
      penisSize: safeRead(() => npc.penissize, 0),
      active: true,
      state: String(safeRead(() => npc.state, '') || ''),
      distance: optionalNumber(safeRead(() => npc.distance, null)),
      chastity: collectNpcChastity(npc),
      condom: collectNpcCondom(npc),
      orgasms: safeRead(() => finiteNumber(npc.orgasms, 0), 0),
      maxOrgasms: optionalNumber(safeRead(() => npc.maxOrgasms, null)),
      clothes: collectNpcClothes(npc),
      virginity: collectNpcVirginity(npc),
      namedNpcContext,
    });
  }

  return result;
}

/** Collect an NPC's worn clothing per slot (naked / missing slots omitted). */
function collectNpcClothes(
  npc: Record<string, any>,
): { slot: string; name: string; integrity: number }[] {
  const raw = safeRead(() => npc.clothes, null);
  if (!raw || typeof raw !== 'object') return [];
  const result: { slot: string; name: string; integrity: number }[] = [];
  for (const [slot, item] of Object.entries(raw as Record<string, any>)) {
    if (slot === 'set' || !item || typeof item !== 'object') continue;
    const name = safeRead(() => item.name, '');
    if (!name || name === 'naked') continue;
    const integrity = safeRead(() => finiteNumber(item.integrity, 0), 0);
    result.push({ slot, name: String(name), integrity });
  }
  return result;
}

/** Collect non-empty chastity device entries for an NPC. */
function collectNpcChastity(npc: Record<string, any>): Record<string, string> {
  const result: Record<string, string> = {};
  const raw = safeRead(() => npc.chastity, null);
  if (!raw || typeof raw !== 'object') return result;
  for (const [part, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string' && value) result[part] = value;
  }
  return result;
}

/** Collect condom status for an NPC (null when the NPC has no condom record). */
function collectNpcCondom(npc: Record<string, any>): { worn: boolean; willUse: boolean } | null {
  const raw = safeRead(() => npc.condom, null);
  if (!raw || typeof raw !== 'object') return null;
  return {
    worn: safeRead(() => (raw as any).worn === true, false),
    willUse: safeRead(() => (raw as any).willUse === true, false),
  };
}

/**
 * Collect persistent relationship context for a named NPC (§3.2.3).
 *
 * Uses `$npcrow` to detect whether the combat slot maps to a named NPC,
 * then reads persistent relationship data from `C.npc[name]` / `$NPCName[idx]`.
 *
 * Returns `null` for generic (randomly generated) NPCs.
 */
function collectNamedNpcContext(
  V: Record<string, any>,
  slot: number,
): NamedNpcContext | null {
  const npcRow: number[] = safeRead(() => V.npcrow, []);
  const npcNames: string[] = safeRead(() => V.npc, []);
  const namedIdx = npcRow.indexOf(slot);

  if (namedIdx < 0) return null; // Not a named NPC.

  const npcName = npcNames[namedIdx];
  if (!npcName) return null;

  // Read persistent data from C.npc (alias) or V.NPCName (direct).
  const C = getC();
  const setup = getSetup();
  const namedNpc = safeRead(() => C?.npc?.[npcName], null);

  if (!namedNpc) {
    logger.warn(`Named NPC "${npcName}" in slot ${slot} — persistent data unavailable`);
    return null;
  }

  const loveInterests: string[] = safeRead(() => setup?.loveInterestNpc, []);

  return {
    npcName,
    love: safeRead(() => namedNpc.love, 0),
    lust: safeRead(() => namedNpc.lust, 0),
    dom: safeRead(() => namedNpc.dom, 0),
    rage: safeRead(() => namedNpc.rage, 0),
    isLoveInterest: loveInterests.includes(npcName),
    loveAlias: resolveLoveAlias(setup, npcName),
  };
}

/** Collect NPC virginity map (mirrors player virginity collection). */
function collectNpcVirginity(npc: Record<string, any>): Record<string, boolean> {
  const virginity: Record<string, boolean> = {};
  for (const key of VIRGINITY_KEYS) {
    virginity[key] = safeRead(() => npc.virginity?.[key], false) === true;
  }
  return virginity;
}

/**
 * Compute the display name for an NPC in combat context.
 *
 * Mirrors the logic of the game's `<<combatperson>>` widget but uses the
 * pre-computed `fullDescription` field instead of hardcoded English template
 * words, so it works correctly with localized (e.g. Chinese) game builds.
 *
 * Decision tree (matches `<<combatperson>>`):
 * 1. Named NPC + name_known  → fullDescription (e.g. "Robin")
 * 2. Named NPC + unknown     → description (the NPC title, e.g. "pale figure")
 * 3. Generic NPC + name_known → name
 * 4. Beast                    → type (e.g. "dog")
 * 5. Otherwise                → fullDescription (already localized, e.g. "muscular man" / "阳刚男人")
 */
function computeDisplayName(
  V: Record<string, any>,
  npc: Record<string, any>,
  slot: number,
): string {
  // Check if this slot corresponds to a named NPC.
  const npcRow: number[] = safeRead(() => V.npcrow, []);
  const npcNum: number[] = safeRead(() => V.npcnum, []);
  const namedIdx = npcRow.indexOf(slot);

  if (namedIdx >= 0) {
    // This is a named NPC (has entry in $npcrow).
    const nameKnown = safeRead(() => npc.name_known, 0) === 1;
    if (nameKnown) {
      // Named NPC whose name the player knows → use fullDescription (= NPC name).
      const nameNumIdx = npcNum[namedIdx];
      const npcNameObj = safeRead(() => V.NPCName?.[nameNumIdx], null);
      if (npcNameObj?.title) {
        return String(npcNameObj.title);
      }
      return safeRead(() => npc.fullDescription, '') || 'unknown';
    }
    // Named NPC whose name the player does NOT know → use description
    // (e.g. "pale figure", "muscular man"), NOT the real name.
    const desc = safeRead(() => npc.description, '');
    if (desc) return String(desc);
  }

  // Generic NPC whose name is known (e.g. learned mid-combat).
  if (safeRead(() => npc.name_known, 0) === 1) {
    const name = safeRead(() => npc.name, '');
    if (name) return String(name);
  }

  // Beast types → use type directly (e.g. "dog", "pig", "tentacle").
  const type = safeRead(() => npc.type, 'human');
  if (type !== 'human') {
    return String(type);
  }

  // Generic human NPC → use fullDescription (already localized by game/translation mod).
  // fullDescription = description + genderWord, set at NPC creation time.
  // e.g. "muscular man" (EN), "阳刚男人" (ZH), "slim girl" (EN), etc.
  const fullDesc = safeRead(() => npc.fullDescription, '');
  if (fullDesc) return String(fullDesc);

  // Fallback: description only.
  return safeRead(() => npc.description, 'unknown') || 'unknown';
}

// ── Clothing ───────────────────────────────────────────────

function collectClothing(V: Record<string, any>): ClothingSlotSnapshot[] {
  const result: ClothingSlotSnapshot[] = [];
  // DoL trims integrity_max from worn items at runtime (clothesDataTrimmer).
  // Use window.clothingData(slot, item, 'integrity_max') for the canonical value.
  const clothingDataFn = (window as any).clothingData as
    ((slot: string, item: any, data: string) => any) | undefined;

  for (const slot of CLOTHING_SLOTS) {
    const item = safeRead(() => V.worn?.[slot], null);
    if (!item || !item.name || item.name === 'naked') continue;

    const integrityMax = clothingDataFn
      ? safeRead(() => clothingDataFn!(slot, item, 'integrity_max'), 100)
      : safeRead(() => item.integrity_max, 100);

    const wetKeys = CLOTHING_WET_KEYS[slot];
    const wet = wetKeys ? safeRead(() => finiteNumber(V[wetKeys[0]], 0), 0) : 0;
    const wetStage = wetKeys ? safeRead(() => finiteNumber(V[wetKeys[1]], 0), 0) : 0;

    result.push({
      slot,
      name: safeRead(() => item.name, ''),
      integrity: safeRead(() => item.integrity, 0),
      integrityMax: integrityMax || 100,
      state: safeRead(() => item.state, 0),
      exposed: safeRead(() => item.exposed, 0),
      vaginaExposed: safeRead(() => item.vagina_exposed, 0),
      anusExposed: safeRead(() => item.anus_exposed, 0),
      wet,
      wetStage,
    });
  }

  return result;
}

// ── Player Statistics ──────────────────────────────────────

/**
 * Collect all tracked player statistics from SugarCube variables.
 * Returns a flat key-value map of statistic names → counts.
 */
function collectStats(V: Record<string, any>): Record<string, number | undefined> {
  const result: Record<string, number | undefined> = {};
  const statKeys = getAllStatKeys();

  for (const key of statKeys) {
    const value = safeRead(() => V[key], undefined);
    // Store only if defined; omit undefined values to keep snapshot compact
    if (value !== undefined) {
      result[key] = typeof value === 'number' ? value : 0;
    }
  }

  return result;
}
