/**
 * Physiological cycle semantics — reads DoL's menstrual / fertility cycle and
 * pregnancy state into a compact, awareness-gated snapshot.
 *
 * Data sources in DoL 0.5.12.13:
 *   $settings.fertilityCycleEnabled
 *   $sexStats.vagina.menstruation
 *     { running, currentState, currentDay, currentDaysMax, stages,
 *       fertileLeadDays, periodEnabled, recoveryTime, recoveryStage }
 *   playerIsPregnant() / playerAwareTheyArePregnant()
 *   playerPregnancyProgress() / getPlayerPregnancy() / pregnancyDaysEta()
 *   cycleFertilityRamp() / playerPregnancyRisk() / PregnancyConstants
 *
 * Every read is defensive: mods or saves may omit fields or game helpers.
 */
import { safeRead } from '../access.js';
import type { PlayerCycleSnapshot, PlayerPregnancySnapshot } from '../combat/types.js';

const RISK_FALLBACK_LABELS = ['very safe', 'safe', 'somewhat safe', 'risky', 'dangerous'];

function finiteNumberOrNull(value: unknown): number | null {
  // Reject nullish / boolean / empty-string values explicitly: Number(null) is 0,
  // which would turn absent fields (recoveryStage, recoveryTime, ...) into 0.
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function readableNumber(value: unknown, fallback: number): number {
  const n = finiteNumberOrNull(value);
  return n === null ? fallback : n;
}

/** Read pregnancy-related helpers safely (all are optional globals in DoL). */
function collectPregnancy(): PlayerPregnancySnapshot {
  const w = window as any;

  const active = safeRead(() => {
    if (typeof w.playerIsPregnant === 'function') return !!w.playerIsPregnant();
    if (typeof w.getActivePregnancies === 'function') {
      const list = w.getActivePregnancies('pc');
      return Array.isArray(list) && list.length > 0;
    }
    return false;
  }, false);

  const aware = active && safeRead(() => {
    if (typeof w.playerAwareTheyArePregnant === 'function') {
      return !!w.playerAwareTheyArePregnant();
    }
    return false;
  }, false);

  let progressPercent: number | null = null;
  let daysUntilDue: number | null = null;

  // Only expose numeric progression once the character knows about it —
  // otherwise the narration model could spoil a hidden pregnancy.
  if (active && aware) {
    const progress = safeRead(() => {
      if (typeof w.playerPregnancyProgress !== 'function') return null;
      return w.playerPregnancyProgress(true);
    }, null);
    if (typeof progress === 'number' && Number.isFinite(progress)) {
      progressPercent = Math.round(Math.max(0, Math.min(1, progress)) * 100);
    }

    const days = safeRead(() => {
      if (typeof w.getPlayerPregnancy !== 'function' || typeof w.pregnancyDaysEta !== 'function') {
        return null;
      }
      const pregnancy = w.getPlayerPregnancy();
      if (!pregnancy) return null;
      return w.pregnancyDaysEta(pregnancy);
    }, null);
    if (typeof days === 'number' && Number.isFinite(days)) {
      daysUntilDue = Math.max(0, Math.floor(days));
    }
  }

  return { active, aware, progressPercent, daysUntilDue };
}

/** Build the player's physiological cycle snapshot from live game state. */
export function collectPlayerCycle(V: Record<string, any>): PlayerCycleSnapshot {
  const m = safeRead(() => V.sexStats?.vagina?.menstruation, null) as Record<string, any> | null;
  const enabled = safeRead(() => V.settings?.fertilityCycleEnabled !== false, true);
  const running = safeRead(() => m?.running === true, false);
  const state = String(safeRead(() => m?.currentState, 'unknown') || 'unknown');
  const currentDay = finiteNumberOrNull(safeRead(() => m?.currentDay, null));
  const currentDaysMax = finiteNumberOrNull(safeRead(() => m?.currentDaysMax, null));
  const recoveryStage = finiteNumberOrNull(safeRead(() => m?.recoveryStage, null));
  const recoveryDaysLeft = finiteNumberOrNull(safeRead(() => m?.recoveryTime, null));

  const stagesRaw = safeRead(() => m?.stages, null);
  const parsedStages: number[] | null = Array.isArray(stagesRaw) && stagesRaw.length >= 4
    ? stagesRaw.slice(0, 4).map((x: unknown) => finiteNumberOrNull(x)) as any
    : null;
  const stagesValid = !!parsedStages && parsedStages.every((x) => typeof x === 'number' && Number.isFinite(x));
  const stages = stagesValid ? parsedStages : null;

  const fertileLeadDays = readableNumber(
    safeRead(() => m?.fertileLeadDays, null),
    readableNumber(safeRead(() => (window as any).PregnancyConstants?.menstrualCycle?.fertileLeadDaysMin, null), 5) + 1,
  );
  const lutealTailDays = readableNumber(
    safeRead(() => (window as any).PregnancyConstants?.menstrualCycle?.lutealTailDays, null),
    2,
  );

  let phase = 'unknown';
  let fertileWindow = false;
  let pregnancyRisk: string | null = null;

  if (!enabled) {
    phase = 'disabled';
  } else if (!running) {
    phase = 'inactive';
  } else if (state === 'pregnant') {
    phase = 'pregnant';
  } else if (state === 'recovering') {
    phase = 'recovering';
  } else if (state === 'normal' || state === 'unknown') {
    if (currentDay !== null && stages) {
      const menstrualEnd = stages[1];
      const ovulationStart = stages[2];
      const ovulationEnd = stages[3];
      const fertileStart = ovulationStart - fertileLeadDays;
      const fertileEnd = ovulationEnd + lutealTailDays;
      const periodEnabled = safeRead(() => m?.periodEnabled !== false, true);

      if (currentDay < menstrualEnd && periodEnabled) {
        phase = 'menstrual';
      } else if (currentDay >= ovulationStart && currentDay < ovulationEnd) {
        phase = 'ovulation';
      } else if (currentDay > fertileStart && currentDay < fertileEnd) {
        phase = 'fertile';
      } else if (currentDay <= fertileStart) {
        phase = 'follicular';
      } else {
        phase = 'luteal';
      }

      // Prefer DoL's own fertility curve for the fertile-window flag.
      const ramp = safeRead(() => {
        const fn = (window as any).cycleFertilityRamp;
        return typeof fn === 'function' ? fn(currentDay) : null;
      }, null);
      fertileWindow = typeof ramp === 'number' && Number.isFinite(ramp)
        ? ramp > 0
        : (currentDay > fertileStart && currentDay < fertileEnd);

      // In-game pregnancy risk meter label for today, if available.
      const riskIndex = safeRead(() => {
        const fn = (window as any).playerPregnancyRisk;
        return typeof fn === 'function' ? fn() : null;
      }, null);
      if (typeof riskIndex === 'number' && Number.isFinite(riskIndex)) {
        const labels = safeRead(() => (window as any).PregnancyConstants?.riskMeterLabels, null);
        if (Array.isArray(labels) && labels[riskIndex]?.text) {
          pregnancyRisk = String(labels[riskIndex].text);
        } else if (riskIndex >= 0 && riskIndex < RISK_FALLBACK_LABELS.length) {
          pregnancyRisk = RISK_FALLBACK_LABELS[riskIndex];
        }
      }
    } else {
      phase = state === 'unknown' ? 'unknown' : 'normal';
    }
  } else {
    phase = state;
  }

  return {
    enabled,
    running,
    state,
    phase,
    currentDay,
    currentDaysMax,
    fertileWindow,
    pregnancyRisk,
    recoveryStage,
    recoveryDaysLeft,
    pregnancy: collectPregnancy(),
  };
}