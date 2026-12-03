import type { Result as CoreResult } from 'calc-runtime/core/result';
import type { BattleCalcKoBreakdownEntry } from './battleCalc.types';

/**
 * Flatten a raw calc-runtime damage roll set into a single list of possible
 * total damage values (summing per-hit rolls for multi-hit moves).
 */
export function getDamageRolls(damage: CoreResult['damage']): number[] {
  if (typeof damage === 'number') {
    return [damage];
  }

  if (damage.length === 0) {
    return [0];
  }

  if (typeof damage[0] === 'number') {
    return damage as number[];
  }

  const hits = damage as number[][];
  const rollCount = Math.max(...hits.map((rolls) => rolls.length));
  const totals: number[] = [];

  for (let i = 0; i < rollCount; i++) {
    let total = 0;
    for (const rolls of hits) {
      total += rolls[i] ?? rolls[rolls.length - 1] ?? 0;
    }
    totals.push(total);
  }

  return totals.length > 0 ? totals : [0];
}

/**
 * Chance (0-1) that summing `hits` independent draws from `rolls` reaches
 * at least `hp`. Uses a small frequency-map convolution since `rolls` is
 * typically 16 equally-likely values and `hits` is capped at 4.
 */
function chanceToKoWithinHits(
  rolls: readonly number[],
  hits: number,
  hp: number,
): number {
  if (hp <= 0) {
    return 1;
  }

  let distribution = new Map<number, number>([[0, 1]]);

  for (let hit = 0; hit < hits; hit++) {
    const next = new Map<number, number>();

    for (const [sum, count] of distribution) {
      for (const roll of rolls) {
        const newSum = sum + roll;
        next.set(newSum, (next.get(newSum) ?? 0) + count);
      }
    }

    distribution = next;
  }

  let total = 0;
  let koCount = 0;

  for (const [sum, count] of distribution) {
    total += count;
    if (sum >= hp) {
      koCount += count;
    }
  }

  return total > 0 ? koCount / total : 0;
}

const KO_BREAKDOWN_HIT_COUNTS = [1, 2, 3, 4] as const;

export function getKoBreakdown(
  rolls: readonly number[],
  hp: number,
): BattleCalcKoBreakdownEntry[] {
  const cumulativeKoChance = [0, ...KO_BREAKDOWN_HIT_COUNTS].map((hits) =>
    hits === 0 ? 0 : chanceToKoWithinHits(rolls, hits, hp),
  );

  return KO_BREAKDOWN_HIT_COUNTS.map((hits, index) => ({
    hits,
    label: hits === 1 ? 'OHKO' : `${hits}HKO`,
    chance: Math.max(
      0,
      cumulativeKoChance[index + 1] - cumulativeKoChance[index],
    ),
  }));
}
