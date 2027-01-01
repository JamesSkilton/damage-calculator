import type {
  BattlePlanPartyState,
  BattlePlanStepResult,
} from 'domain/battlePlan';
import type { BattlePlanState } from './battlePlanState';
import type { ResolvedBattlePlanStep } from './battlePlanShared';

export function snapshotBattlePlanStep(
  state: BattlePlanState,
  step: ResolvedBattlePlanStep,
): BattlePlanStepResult {
  const {
    rosters,
    activeIds,
    statusById,
    eatenBerries,
    maybeEatenBerries,
    itemsById,
    consumedItems,
    maybeConsumedItems,
    unburdenActive,
    boostsById,
    typesById,
    maxHpById,
    chargingMoves,
  } = state;
  const { stepEvents, stepHealing, currentField } = state;
  return {
    ...step,
    chargingMoves: Object.fromEntries(
      [...chargingMoves].map(([id, charge]) => [id, charge.move]),
    ),
    itemEvents: stepEvents,
    healing: stepHealing,
    field: currentField,
    statuses: Object.fromEntries(statusById),
    eatenBerries: Object.fromEntries([
      ...[...eatenBerries].map((id) => [id, 'yes' as const] as const),
      ...[...maybeEatenBerries].map((id) => [id, 'maybe' as const] as const),
    ]),
    items: Object.fromEntries(
      [...rosters.attacker, ...rosters.defender]
        .filter((entry) => itemsById.get(entry.id))
        .map((entry) => [
          entry.id,
          consumedItems.has(entry.id)
            ? 'consumed'
            : maybeConsumedItems.has(entry.id)
              ? 'maybe-consumed'
              : 'held',
        ]),
    ),
    heldItems: Object.fromEntries(itemsById),
    unburdenActive: Object.fromEntries(
      [...rosters.attacker, ...rosters.defender]
        .filter((entry) => entry.combatant.ability === 'Unburden')
        .map((entry) => [entry.id, unburdenActive.has(entry.id)]),
    ),
    boosts: Object.fromEntries(
      Array.from(boostsById, ([id, value]) => [id, { ...value }]),
    ),
    types: Object.fromEntries(
      Array.from(typesById, ([id, value]) => [id, [...value]]),
    ),
    maxHp: {
      attacker: maxHpById.get(activeIds.attacker) ?? 0,
      defender: maxHpById.get(activeIds.defender) ?? 0,
    },
  };
}

export function snapshotBattlePlanParty(
  state: BattlePlanState,
): BattlePlanPartyState {
  const {
    rosters,
    getHp,
    maxHpById,
    statusById,
    itemsById,
    consumedItems,
    maybeConsumedItems,
    unconsumedHp,
  } = state;
  return Object.fromEntries(
    rosters.attacker.map((entry) => [
      entry.id,
      {
        hp: { ...getHp(entry) },
        maxHp: maxHpById.get(entry.id),
        status: statusById.get(entry.id),
        item: itemsById.get(entry.id),
        itemState: consumedItems.has(entry.id)
          ? 'consumed'
          : maybeConsumedItems.has(entry.id)
            ? 'maybe-consumed'
            : 'held',
        unconsumedHp: unconsumedHp.get(entry.id),
      },
    ]),
  );
}
