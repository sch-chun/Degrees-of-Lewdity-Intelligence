/**
 * Enemy ejaculation statistics → human-readable ejaculation locations.
 *
 * In DoL 0.5.12.13 the human `<<ejaculation>>` widget no longer bumps
 * `$enemyejaculated` (only `<<beastejaculation>>` does — see
 * `Widgets BeastEjaculation`).  What every enemy ejaculation reliably leaves
 * behind is the `*ejacstat` family of player statistics
 * (`Widgets` → `vaginalejacstat`, `faceejacstat`, ...), which the state
 * collector already snapshots in `state.stats`.
 *
 * NOTE: `penileejacstat` is the PLAYER ejaculating into others (see
 * `Widgets Orgasm` / Statistics: "Ejaculated in others") and `ejacstat` is
 * the grand total — neither is listed as an enemy ejaculation site.
 */
export interface EjaculationSiteStat {
  /** SugarCube stat variable name (matches `PLAYER_STATS_KEYS`). */
  statKey: string;
  /** Short human-readable location label (for prompts / event deltas). */
  site: string;
  /** Whether the release happened inside a body cavity (creampie). */
  internal: boolean;
}

/** Enemy ejaculation location counters tracked by DoL 0.5.12.13. */
export const ENEMY_EJACULATION_SITE_STATS: readonly EjaculationSiteStat[] = [
  { statKey: 'vaginalejacstat', site: 'inside vagina (creampie)', internal: true },
  { statKey: 'vaginalentranceejacstat', site: 'vagina entrance (outside)', internal: false },
  { statKey: 'analejacstat', site: 'inside anus (creampie)', internal: true },
  { statKey: 'oralejacstat', site: 'into mouth (oral)', internal: true },
  { statKey: 'cunnilingusejacstat', site: 'into mouth (oral)', internal: true },
  { statKey: 'faceejacstat', site: 'on face', internal: false },
  { statKey: 'hairejacstat', site: 'in hair', internal: false },
  { statKey: 'neckejacstat', site: 'on neck', internal: false },
  { statKey: 'chestejacstat', site: 'on chest/breasts', internal: false },
  { statKey: 'tummyejacstat', site: 'on tummy', internal: false },
  { statKey: 'thighejacstat', site: 'on thighs', internal: false },
  { statKey: 'bottomejacstat', site: 'on bottom', internal: false },
  { statKey: 'feetejacstat', site: 'on feet', internal: false },
  { statKey: 'handejacstat', site: 'on hands/arms', internal: false },
];

/** Grand-total counter incremented on every enemy ejaculation. */
export const ENEMY_EJACULATION_TOTAL_STAT = 'ejacstat';

/** Stat-change shape shared with `DeltaSnapshot.statChanges`. */
export interface StatChange {
  field: string;
  from: any;
  to: any;
}

function statDelta(change: StatChange): number {
  const from = typeof change.from === 'number' ? change.from : Number(change.from ?? 0) || 0;
  const to = typeof change.to === 'number' ? change.to : Number(change.to ?? 0) || 0;
  return to - from;
}

/**
 * Extract positive enemy-ejaculation site increments from `statChanges`.
 *
 * @returns One entry per ejaculation location counter that increased.
 */
export function getEjaculationSiteIncrements(
  statChanges: StatChange[] | null | undefined,
): { statKey: string; site: string; count: number; internal: boolean }[] {
  if (!statChanges || statChanges.length === 0) return [];

  const byKey = new Map(statChanges.map((c) => [c.field, c]));
  const result: { statKey: string; site: string; count: number; internal: boolean }[] = [];

  for (const info of ENEMY_EJACULATION_SITE_STATS) {
    const change = byKey.get(info.statKey);
    if (!change) continue;
    const delta = statDelta(change);
    if (delta > 0) {
      result.push({ statKey: info.statKey, site: info.site, count: delta, internal: info.internal });
    }
  }
  return result;
}

/** Total `$ejacstat` increase this passage (0 when unchanged / missing). */
export function getTotalEjaculationStatDelta(
  statChanges: StatChange[] | null | undefined,
): number {
  if (!statChanges || statChanges.length === 0) return 0;
  const change = statChanges.find((c) => c.field === ENEMY_EJACULATION_TOTAL_STAT);
  if (!change) return 0;
  const delta = statDelta(change);
  return delta > 0 ? delta : 0;
}