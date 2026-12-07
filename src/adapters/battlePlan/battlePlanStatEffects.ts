import type {
  BattlePlanHpRange,
  BattlePlanInput,
  BattlePlanRosterEntry,
} from 'domain/battlePlan';
import type { BattleStatBoosts } from 'domain/shared';
import { Generations } from 'calc-runtime/core/data';
import { toID } from 'calc-runtime/core/util';
import { intimidateBoosts } from 'calc-runtime/core/mechanics/intimidate';

interface StatEffectsContext {
  generation: BattlePlanInput['generation'];
  getField: () => BattlePlanInput['field'];
  getEvents: () => string[];
  boostsById: Map<string, BattleStatBoosts>;
  maxHpById: Map<string, number>;
  getBoosts: (entry: BattlePlanRosterEntry) => BattleStatBoosts;
  getHp: (entry: BattlePlanRosterEntry) => BattlePlanHpRange;
  heldItem: (entry: BattlePlanRosterEntry) => string | undefined;
  markConsumed: (entry: BattlePlanRosterEntry, certain: boolean) => void;
}

export function createBattlePlanStatEffects({
  generation,
  getField,
  getEvents,
  boostsById,
  maxHpById,
  getBoosts,
  getHp,
  heldItem,
  markConsumed,
}: StatEffectsContext) {
  const boostStat = (
    entry: BattlePlanRosterEntry,
    stat: keyof BattleStatBoosts,
    stages: number,
  ) => {
    const next = { ...getBoosts(entry) };
    next[stat] = Math.max(-6, Math.min(6, (next[stat] ?? 0) + stages));
    boostsById.set(entry.id, next);
  };
  const applyMoveStatDrop = (
    source: BattlePlanRosterEntry,
    target: BattlePlanRosterEntry,
    stat: keyof BattleStatBoosts,
  ) => {
    const targetAbility = effectiveAbility(target);
    const sourceAbility = effectiveAbility(source);
    const moldBreaker =
      generation >= 4 &&
      ['Mold Breaker', 'Teravolt', 'Turboblaze'].includes(sourceAbility ?? '');
    const targetItem = heldItem(target);
    const targetItemActive =
      targetAbility !== 'Klutz' && !getField().isMagicRoom;
    if (
      (generation >= 3 && targetAbility === 'Shield Dust' && !moldBreaker) ||
      (generation >= 9 && targetItemActive && targetItem === 'Covert Cloak') ||
      (!moldBreaker &&
        (['Clear Body', 'White Smoke', 'Full Metal Body'].includes(
          targetAbility ?? '',
        ) ||
          (generation >= 6 &&
            targetAbility === 'Flower Veil' &&
            target.combatant.types.includes('Grass')))) ||
      (generation >= 9 && targetItemActive && targetItem === 'Clear Amulet')
    ) {
      return;
    }

    const actualStages =
      targetAbility === 'Contrary' ? 1 : targetAbility === 'Simple' ? -2 : -1;
    const previous = getBoosts(target)[stat] ?? 0;
    boostStat(target, stat, actualStages);
    const change = (getBoosts(target)[stat] ?? 0) - previous;
    if (change !== 0) {
      getEvents().push(
        `${target.label}: ${stat.toUpperCase()} ${change < 0 ? 'fell' : 'rose'} ${Math.abs(change)} stage${Math.abs(change) === 1 ? '' : 's'}`,
      );
    }
    if (change >= 0) return;

    if (targetAbility === 'Defiant') {
      boostStat(target, 'atk', 2);
      getEvents().push(`${target.label}: ATK rose 2 stages from Defiant`);
    }
    if (targetAbility === 'Competitive') {
      boostStat(target, 'spa', 2);
      getEvents().push(`${target.label}: SpA rose 2 stages from Competitive`);
    }
    if (targetItemActive && targetItem === 'White Herb') {
      const restored = { ...getBoosts(target) };
      for (const boostedStat of Object.keys(
        restored,
      ) as (keyof BattleStatBoosts)[]) {
        if ((restored[boostedStat] ?? 0) < 0) restored[boostedStat] = 0;
      }
      boostsById.set(target.id, restored);
      markConsumed(target, true);
      getEvents().push(`${target.label}: White Herb restored lowered stats`);
    }
  };
  const effectiveAbility = (entry: BattlePlanRosterEntry) =>
    entry.combatant.ability ||
    Generations.get(generation)?.species.get(toID(entry.combatant.species))
      ?.abilities?.[0];
  const applyIntimidate = (
    source: BattlePlanRosterEntry,
    target: BattlePlanRosterEntry,
  ) => {
    if (
      (generation !== 0 && generation < 3) ||
      effectiveAbility(source) !== 'Intimidate'
    )
      return;
    if (maxHpById.has(target.id) && getHp(target).max === 0) return;
    const ability = effectiveAbility(target);
    const item =
      (generation >= 4 && ability === 'Klutz') ||
      ((generation === 0 || generation >= 5) && getField().isMagicRoom)
        ? undefined
        : heldItem(target);
    boostsById.set(
      target.id,
      intimidateBoosts(generation, ability, item, getBoosts(target)),
    );
  };
  return { boostStat, applyMoveStatDrop, effectiveAbility, applyIntimidate };
}
