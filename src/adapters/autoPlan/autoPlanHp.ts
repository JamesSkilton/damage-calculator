import type { BattleCombatant, BattleGeneration } from 'domain/index';
import type { BattlePlanAction, BattlePlanStepResult } from 'domain/battlePlan';
import { cachedBattleCalcBreakdowns } from './autoPlanCache';
import type { AutoPlanHpDistribution, AutoPlanInput } from './autoPlan.types';
import { toID } from 'calc-runtime/core/util';

const MAX_HP_DISTRIBUTION_STATES = 256;

export interface AutoPlanLine {
  actions: BattlePlanAction[];
  results: BattlePlanStepResult[];
  /** The attacker has already lost its action to the current sleep. */
  sleepServed: boolean;
  setupUsed: number;
  statusUsed: boolean;
  lockedMove?: string;
  defenderChoice?: string;
  confusionTurns?: number;
}

export function hpDistributionFromRange(
  range: { min: number; max: number },
  maxHp: number,
): Map<number, number> {
  const min = Math.max(0, Math.min(maxHp, Math.floor(range.min)));
  const max = Math.max(min, Math.min(maxHp, Math.floor(range.max)));
  const distribution = new Map<number, number>();
  const probability = 1 / (max - min + 1);
  for (let hp = min; hp <= max; hp++) distribution.set(hp, probability);
  return pruneHpDistribution(distribution);
}

export function expectedHpFromDistribution(
  distribution: AutoPlanHpDistribution | undefined,
  fallback: number,
): number {
  return distribution
    ? [...distribution].reduce(
        (sum, [hp, probability]) => sum + hp * probability,
        0,
      )
    : fallback;
}

function pruneHpDistribution(
  distribution: ReadonlyMap<number, number>,
): Map<number, number> {
  const normalized = new Map<number, number>();
  const total = [...distribution.values()].reduce(
    (sum, probability) => sum + probability,
    0,
  );
  if (total <= 0) return new Map([[0, 1]]);
  for (const [hp, probability] of distribution) {
    normalized.set(hp, probability / total);
  }
  if (normalized.size <= MAX_HP_DISTRIBUTION_STATES) return normalized;

  const ranked = [...normalized].sort((a, b) => b[1] - a[1]);
  const kept = ranked.slice(0, MAX_HP_DISTRIBUTION_STATES - 1);
  const tail = ranked.slice(MAX_HP_DISTRIBUTION_STATES - 1);
  const lowestTailHp = Math.min(...tail.map(([hp]) => hp));
  const result = new Map(kept);
  result.set(
    lowestTailHp,
    (result.get(lowestTailHp) ?? 0) +
      tail.reduce((sum, [, probability]) => sum + probability, 0),
  );
  return result;
}

function damageRollProbabilities(
  details: ReturnType<typeof cachedBattleCalcBreakdowns>[number]['details'],
): [number, number][] {
  if (!details?.damageRollFrequency.length) return [[0, 1]];
  const total = details.damageRollFrequency.reduce(
    (sum, entry) => sum + entry.count,
    0,
  );
  return details.damageRollFrequency.map(({ damage, count }) => [
    damage,
    count / total,
  ]);
}

function applyDamageDistribution(
  current: ReadonlyMap<number, number>,
  damage: readonly [number, number][],
  maxHp: number,
): Map<number, number> {
  const next = new Map<number, number>();
  for (const [hp, hpProbability] of current) {
    for (const [amount, damageProbability] of damage) {
      const remaining = Math.max(0, Math.min(maxHp, hp - amount));
      next.set(
        remaining,
        (next.get(remaining) ?? 0) + hpProbability * damageProbability,
      );
    }
  }
  return pruneHpDistribution(next);
}

function applyDeterministicHpChange(
  current: ReadonlyMap<number, number>,
  hpChange: number,
  maxHp: number,
): Map<number, number> {
  const next = new Map<number, number>();
  for (const [hp, probability] of current) {
    const updated = Math.max(0, Math.min(maxHp, hp - hpChange));
    next.set(updated, (next.get(updated) ?? 0) + probability);
  }
  return pruneHpDistribution(next);
}

function criticalHitProbability(generation: BattleGeneration): number {
  return generation >= 6 ? 1 / 24 : 1 / 16;
}

export function estimateLineFaintProbability(
  input: AutoPlanInput,
  line: AutoPlanLine,
  attackerId: string,
): { probability: number; hpDistribution: AutoPlanHpDistribution } {
  const attacker = input.attackerRoster.find(
    (entry) => entry.id === attackerId,
  );
  const defender = input.defenderRoster.find(
    (entry) => entry.id === input.defenderRosterId,
  );
  if (!attacker || !defender) {
    return { probability: 0, hpDistribution: new Map([[0, 1]]) };
  }
  const probeMove = input.attackerMoves[0] ?? {
    name: 'Tackle',
    isCrit: false,
    hits: 1,
    isStellarFirstUse: false,
    timesUsed: 1,
  };
  const hpProbe = cachedBattleCalcBreakdowns({
    generation: input.generation,
    attacker: attacker.combatant,
    defender: defender.combatant,
    field: input.field,
    moves: [probeMove],
    attackerTypes: input.simulationHistory
      ? attacker.combatant.types
      : undefined,
    defenderTypes: input.simulationHistory
      ? defender.combatant.types
      : undefined,
  })[0]?.details;
  const maxHp = hpProbe?.attackerMaxHp ?? 0;
  if (maxHp <= 0) return { probability: 0, hpDistribution: new Map([[0, 1]]) };

  const carried = input.initialPartyState?.[attackerId]?.hp;
  const supplied = input.initialHpDistribution?.get(attackerId);
  let distribution = supplied
    ? pruneHpDistribution(supplied)
    : carried
      ? hpDistributionFromRange(carried, maxHp)
      : hpDistributionFromRange(
          {
            min:
              attacker.combatant.currentHp > 0
                ? attacker.combatant.currentHp
                : maxHp,
            max:
              attacker.combatant.currentHp > 0
                ? attacker.combatant.currentHp
                : maxHp,
          },
          maxHp,
        );
  let representativeHp = [...distribution].reduce(
    (sum, [hp, probability]) => sum + hp * probability,
    0,
  );

  for (let index = 0; index < line.results.length; index++) {
    const step = line.results[index];
    const action = step.action;
    if (
      action.type === 'move' &&
      action.actor === 'defender' &&
      !action.move.skipped &&
      !step.movePhase
    ) {
      const activeDefender =
        input.defenderRoster.find(
          (entry) => entry.id === step.activePokemonId,
        ) ?? defender;
      const defenderHp =
        step.defenderHp.max > 0
          ? step.defenderHp.max
          : activeDefender.combatant.currentHp;
      const liveDefender: BattleCombatant = {
        ...activeDefender.combatant,
        currentHp: Math.max(1, defenderHp),
        status: step.statuses[activeDefender.id],
        boosts:
          step.boosts[activeDefender.id] ?? activeDefender.combatant.boosts,
        types: step.types[activeDefender.id] ?? activeDefender.combatant.types,
        item:
          step.items[activeDefender.id] === 'consumed'
            ? undefined
            : activeDefender.combatant.item,
      };
      const liveAttacker: BattleCombatant = {
        ...attacker.combatant,
        currentHp: Math.max(1, Math.round(representativeHp)),
        status: step.statuses[attackerId],
        boosts: step.boosts[attackerId] ?? attacker.combatant.boosts,
        types: step.types[attackerId] ?? attacker.combatant.types,
        item:
          step.items[attackerId] === 'consumed'
            ? undefined
            : attacker.combatant.item,
      };
      const move = { ...action.move, isCrit: false };
      const field = step.damageBasePower === undefined
        ? step.field
        : {
            ...step.field,
            moveBasePowers: {
              ...step.field.moveBasePowers,
              [toID(move.name)]: step.damageBasePower,
            },
          };
      const normalDetails = cachedBattleCalcBreakdowns({
        generation: input.generation,
        attacker: liveDefender,
        defender: liveAttacker,
        field,
        moves: [move],
        attackerTypes: input.simulationHistory ? liveDefender.types : undefined,
        defenderTypes: input.simulationHistory ? liveAttacker.types : undefined,
      })[0]?.details;
      const criticalDetails = cachedBattleCalcBreakdowns({
        generation: input.generation,
        attacker: liveDefender,
        defender: liveAttacker,
        field,
        moves: [{ ...move, isCrit: true }],
        attackerTypes: input.simulationHistory ? liveDefender.types : undefined,
        defenderTypes: input.simulationHistory ? liveAttacker.types : undefined,
      })[0]?.details;
      if (normalDetails && criticalDetails) {
        const chance = criticalHitProbability(input.generation);
        const rolls = [
          ...damageRollProbabilities(normalDetails).map(
            ([damage, probability]) =>
              [damage, probability * (1 - chance)] as [number, number],
          ),
          ...damageRollProbabilities(criticalDetails).map(
            ([damage, probability]) =>
              [damage, probability * chance] as [number, number],
          ),
        ];
        distribution = applyDamageDistribution(distribution, rolls, maxHp);
      }
      representativeHp = step.attackerHp.max;
      continue;
    }

    if (
      (action.type === 'move' && action.actor === 'attacker') ||
      action.type === 'end-turn'
    ) {
      const previousHp =
        index === 0 ? representativeHp : line.results[index - 1].attackerHp.max;
      const hpChange = previousHp - step.attackerHp.max;
      if (hpChange !== 0) {
        distribution = applyDeterministicHpChange(
          distribution,
          hpChange,
          maxHp,
        );
      }
    }
    representativeHp = step.attackerHp.max;
  }

  return {
    probability: distribution.get(0) ?? 0,
    hpDistribution: distribution,
  };
}
