import type {
  BattleCombatant,
  BattleField,
  BattleGeneration,
  BattleMove,
} from 'domain/index';
import { normalizeCalcResult } from 'adapters/calcResult';
import { calculateBattleRuntime } from 'calc-runtime';
import type { Result as CoreResult } from 'calc-runtime/core/result';
import { computeBattleCalcDetails } from './battleCalc/battleCalc.details';
import {
  createRuntimeMove,
  formatMoveLabel,
} from './battleCalc/battleCalc.move';
import type {
  BattleCalcBreakdown,
  BattleCalcDetails,
  BattleCalcMoveInput,
} from './battleCalc/battleCalc.types';

export type {
  BattleCalcBreakdown,
  BattleCalcDetails,
  BattleCalcKoBreakdownEntry,
  BattleCalcMoveInput,
} from './battleCalc/battleCalc.types';

function createBattleCalcBreakdown(
  slotIndex: number,
  label: string,
  result: ReturnType<typeof normalizeCalcResult> | undefined,
  details: BattleCalcDetails | undefined,
  error: string | undefined,
): BattleCalcBreakdown {
  if (error) {
    return { slotIndex, label, error };
  }

  if (!result) {
    return { slotIndex, label, error: 'Result data is unavailable.' };
  }

  return { slotIndex, label, result, details };
}

function runBattleCalc(
  generation: BattleGeneration,
  attacker: BattleCombatant,
  defender: BattleCombatant,
  field: BattleField,
  move: BattleCalcMoveInput | BattleMove,
  skipIntimidate?: boolean,
  attackerTypes?: BattleCombatant['types'],
  defenderTypes?: BattleCombatant['types'],
): CoreResult {
  return calculateBattleRuntime({
    generation,
    attacker,
    defender,
    attackerTypes,
    defenderTypes,
    move: createRuntimeMove(generation, move),
    field,
    skipIntimidate,
  });
}

export function calculateBattleCalcResult({
  generation,
  attacker,
  defender,
  field,
  move,
}: {
  generation: BattleGeneration;
  attacker: BattleCombatant;
  defender: BattleCombatant;
  field: BattleField;
  move: BattleCalcMoveInput | BattleMove;
}) {
  return normalizeCalcResult(
    runBattleCalc(generation, attacker, defender, field, move),
  );
}

export function buildBattleCalcBreakdowns({
  generation,
  attacker,
  defender,
  field,
  moves,
  skipIntimidate,
  attackerTypes,
  defenderTypes,
}: {
  generation: BattleGeneration;
  attacker: BattleCombatant;
  defender: BattleCombatant;
  field: BattleField;
  moves: readonly BattleCalcMoveInput[];
  skipIntimidate?: boolean;
  attackerTypes?: BattleCombatant['types'];
  defenderTypes?: BattleCombatant['types'];
}): BattleCalcBreakdown[] {
  return moves.reduce<BattleCalcBreakdown[]>((breakdowns, move, slotIndex) => {
    if (!move.name.trim()) {
      return breakdowns;
    }

    try {
      const coreResult = runBattleCalc(
        generation,
        attacker,
        defender,
        field,
        move,
        skipIntimidate,
        attackerTypes,
        defenderTypes,
      );
      const result = normalizeCalcResult(coreResult);
      let isCritOhko = false;
      try {
        const critResult = runBattleCalc(
          generation,
          attacker,
          defender,
          field,
          { ...move, isCrit: true },
          skipIntimidate,
          attackerTypes,
          defenderTypes,
        );
        isCritOhko = critResult.range()[0] >= coreResult.defender.curHP();
      } catch {
        isCritOhko = false;
      }

      breakdowns.push(
        createBattleCalcBreakdown(
          slotIndex,
          formatMoveLabel({ ...move, hits: coreResult.move.hits }),
          result,
          computeBattleCalcDetails(coreResult, isCritOhko),
          undefined,
        ),
      );
    } catch (error) {
      breakdowns.push(
        createBattleCalcBreakdown(
          slotIndex,
          formatMoveLabel(move),
          undefined,
          undefined,
          error instanceof Error ? error.message : 'Unable to calculate',
        ),
      );
    }

    return breakdowns;
  }, []);
}
