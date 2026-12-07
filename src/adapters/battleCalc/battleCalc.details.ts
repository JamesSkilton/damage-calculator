import type { Result as CoreResult } from 'calc-runtime/core/result';
import { getMoveEffectiveness } from 'calc-runtime/core/mechanics/util';
import { getDamageRolls, getKoBreakdown } from './battleCalc.damage';
import type { BattleCalcDetails } from './battleCalc.types';

/**
 * The KO breakdown is an approximation: it convolves the raw per-hit
 * damage roll distribution and does not account for end-of-turn effects,
 * hazards, or toxic counters the way the calculator's internal KO chance
 * logic does.
 */
export function computeBattleCalcDetails(
  coreResult: CoreResult,
  isCritOhko: boolean,
): BattleCalcDetails {
  const rolls = getDamageRolls(coreResult.damage);
  const maxHp = coreResult.defender.maxHP();
  const curHp = coreResult.defender.curHP();
  const [rangeMin, rangeMax] = coreResult.range();

  const toPercent = (value: number) => (maxHp > 0 ? (value / maxHp) * 100 : 0);

  const possibleDamage = Array.from(new Set(rolls)).sort((a, b) => a - b);
  const allDamageRolls = [...rolls].sort((a, b) => a - b);
  const damageRollFrequency = possibleDamage.map((damage) => ({
    damage,
    count: rolls.filter((roll) => roll === damage).length,
  }));
  const averageDamage =
    rolls.reduce((sum, roll) => sum + roll, 0) / rolls.length;

  return {
    percentRange: { min: toPercent(rangeMin), max: toPercent(rangeMax) },
    averageDamage,
    averagePercent: toPercent(averageDamage),
    possibleDamage,
    allDamageRolls,
    damageRollFrequency,
    koBreakdown: getKoBreakdown(rolls, curHp),
    isCritOhko,
    defenderMaxHp: maxHp,
    defenderCurrentHp: curHp,
    attackerMaxHp: coreResult.attacker.maxHP(),
    drain: coreResult.move.drain,
    recoil: coreResult.move.recoil,
    struggleRecoil: coreResult.move.struggleRecoil,
    mindBlownRecoil: coreResult.move.mindBlownRecoil,
    drainHitDamage:
      coreResult.move.drain &&
      Array.isArray(coreResult.damage) &&
      Array.isArray(coreResult.damage[0])
        ? (coreResult.damage as number[][]).map((hit) => ({
            min: Math.min(...hit),
            max: Math.max(...hit),
          }))
        : undefined,
    moveCategory: coreResult.move.category,
    isSuperEffective:
      coreResult.defender.types.reduce(
        (product, type) =>
          product * getMoveEffectiveness(coreResult.gen, coreResult.move, type),
        1,
      ) > 1,
    defenderItemUsed: coreResult.rawDesc.defenderItem,
  };
}
