import type { BattleCombatant } from 'domain/combatant';
import type {
  BattlePlanHpRange,
  BattlePlanMoveAction,
  BattlePlanRosterEntry,
} from 'domain/battlePlan';
import type { BattleCalcDetails } from '../battleCalc/battleCalc.types';
import { getHitBerry } from '../berries';
import { createHpRange, signed } from './battlePlanShared';
import type { BattlePlanState } from './battlePlanState';
import type { createBattlePlanBerryEffects } from './battlePlanBerryEffects';

interface HitBerryContext {
  activeEntry: BattlePlanRosterEntry;
  targetEntry: BattlePlanRosterEntry;
  actingCombatant: BattleCombatant;
  targetCombatant: BattleCombatant;
  actingHp: BattlePlanHpRange;
  damage: BattlePlanHpRange;
  nextTargetHp: BattlePlanHpRange;
  targetItem: string | undefined;
  details: BattleCalcDetails;
}

export function applyBattlePlanHitBerry(
  state: BattlePlanState,
  berryEffects: ReturnType<typeof createBattlePlanBerryEffects>,
  {
    activeEntry,
    targetEntry,
    actingCombatant,
    targetCombatant,
    actingHp,
    damage,
    nextTargetHp,
    targetItem,
    details,
  }: HitBerryContext,
): ReturnType<typeof getHitBerry> {
  const {
    canEat,
    heldItem,
    markConsumed,
    boostStat,
    getHp,
    hpById,
    stepEvents,
    stepHealing,
    updateUnconsumedHp,
  } = state;
  const { applyCheekPouch } = berryEffects;
  // Item reactions to this hit, in the order the game resolves them.
  const hitBerry = canEat(targetEntry)
    ? getHitBerry(heldItem(targetEntry), targetCombatant.ability)
    : undefined;
  const survivesMaybe = nextTargetHp.max > 0 && damage.max > 0;
  const hitTriggers =
    hitBerry !== undefined &&
    survivesMaybe &&
    (hitBerry.when === 'super-effective'
      ? details.isSuperEffective
      : details.moveCategory.toLowerCase() === hitBerry.when);
  if (hitBerry && hitTriggers && targetItem) {
    const certain = nextTargetHp.min > 0 && damage.min > 0;
    const berryName = `${heldItem(targetEntry)}${certain ? '' : ' (possibly)'}`;
    markConsumed(targetEntry, certain);
    const { effect } = hitBerry;
    if (effect.kind === 'boost') {
      if (certain) boostStat(targetEntry, effect.stat, effect.stages);
      stepEvents.push(
        `${targetEntry.label}: ${berryName} ${certain ? 'raised' : 'may raise'} ${effect.stat.toUpperCase()} ${signed(effect.stages)}`,
      );
    } else if (effect.kind === 'heal') {
      const amount = Math.floor(details.defenderMaxHp / effect.divisor);
      const current = getHp(targetEntry);
      const minHeal = certain
        ? Math.min(amount, details.defenderMaxHp - current.max)
        : 0;
      const maxHeal = Math.min(
        amount,
        details.defenderMaxHp - Math.max(1, current.min),
      );
      hpById.set(
        targetEntry.id,
        createHpRange(
          Math.min(details.defenderMaxHp, current.min + (certain ? amount : 0)),
          Math.min(details.defenderMaxHp, current.max + amount),
        ),
      );
      stepEvents.push(
        `${targetEntry.label}: ${berryName} restored ${amount} HP`,
      );
      if (maxHeal > 0) {
        stepHealing.push({
          pokemonId: targetEntry.id,
          source: targetItem,
          amount: { min: minHeal, max: maxHeal },
        });
      }
    } else if (!actingCombatant.ability?.includes('Magic Guard')) {
      const amount = Math.max(
        1,
        Math.floor(details.attackerMaxHp / effect.divisor),
      );
      const current =
        actingHp.max === 0
          ? createHpRange(details.attackerMaxHp, details.attackerMaxHp)
          : actingHp;
      hpById.set(
        activeEntry.id,
        createHpRange(
          current.min - amount,
          certain ? current.max - amount : current.max,
        ),
      );
      updateUnconsumedHp(activeEntry, (hp) =>
        createHpRange(hp.min - amount, certain ? hp.max - amount : hp.max),
      );
      stepEvents.push(
        `${activeEntry.label}: lost ${amount} HP to ${berryName}`,
      );
    }
    applyCheekPouch(targetEntry, certain);
  }

  return hitBerry;
}

export function applyBattlePlanItemMove(
  state: BattlePlanState,
  berryEffects: ReturnType<typeof createBattlePlanBerryEffects>,
  action: BattlePlanMoveAction,
  activeEntry: BattlePlanRosterEntry,
  targetEntry: BattlePlanRosterEntry,
  activeItem: string | undefined,
  damage: BattlePlanHpRange,
): void {
  const {
    isBerry,
    markConsumed,
    stepEvents,
    heldItem,
    canEat,
    maybeConsumedItems,
    boostStat,
    getActiveEntry,
    recyclableItems,
    consumedItems,
    unconsumedHp,
  } = state;
  const { applyEatenBerry } = berryEffects;
  if (
    action.move.name === 'Natural Gift' &&
    activeItem &&
    isBerry(activeItem)
  ) {
    markConsumed(activeEntry, true, null);
    stepEvents.push(
      `${activeEntry.label}: Natural Gift consumed ${activeItem}`,
    );
  } else if (action.move.name === 'Fling' && activeItem) {
    markConsumed(activeEntry, true, null);
    stepEvents.push(`${activeEntry.label}: Fling consumed ${activeItem}`);
  } else if (action.move.name === 'Stuff Cheeks') {
    const berry = heldItem(activeEntry);
    if (berry && isBerry(berry) && canEat(activeEntry)) {
      const effectCertain = !maybeConsumedItems.has(activeEntry.id);
      markConsumed(activeEntry, true, activeEntry, true);
      applyEatenBerry(berry, activeEntry, effectCertain);
      if (effectCertain) boostStat(activeEntry, 'def', 2);
      stepEvents.push(
        `${activeEntry.label}: Defense ${effectCertain ? 'rose' : 'may rise'} +2`,
      );
    }
  } else if (action.move.name === 'Teatime') {
    for (const entry of [
      getActiveEntry('attacker'),
      getActiveEntry('defender'),
    ]) {
      if (!entry) continue;
      const berry = heldItem(entry);
      if (!berry || !isBerry(berry) || !canEat(entry)) continue;
      const effectCertain = !maybeConsumedItems.has(entry.id);
      markConsumed(entry, true);
      applyEatenBerry(berry, entry, effectCertain);
    }
  } else if (action.move.name === 'Bug Bite' || action.move.name === 'Pluck') {
    const berry = heldItem(targetEntry);
    if (berry && isBerry(berry) && canEat(activeEntry) && damage.max > 0) {
      const eaterCertain = !maybeConsumedItems.has(targetEntry.id);
      markConsumed(targetEntry, true, activeEntry, eaterCertain);
      stepEvents.push(
        `${targetEntry.label}: lost ${berry} to ${action.move.name}`,
      );
      applyEatenBerry(berry, activeEntry, eaterCertain);
    }
  } else if (action.move.name === 'Recycle') {
    const item = recyclableItems.get(activeEntry.id);
    if (item) {
      consumedItems.delete(activeEntry.id);
      maybeConsumedItems.delete(activeEntry.id);
      unconsumedHp.delete(activeEntry.id);
      recyclableItems.delete(activeEntry.id);
      stepEvents.push(`${activeEntry.label}: recycled ${item}`);
    }
  }
}
