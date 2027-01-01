import type { BattleCombatant } from 'domain/combatant';
import type {
  BattlePlanHpRange,
  BattlePlanMoveAction,
  BattlePlanRosterEntry,
} from 'domain/battlePlan';
import type { BattlePlanState } from './battlePlanState';

export function applyBattlePlanMoveFieldEffects(
  state: BattlePlanState,
  action: BattlePlanMoveAction,
  activeEntry: BattlePlanRosterEntry,
  targetEntry: BattlePlanRosterEntry,
  targetCombatant: BattleCombatant,
  resolvedTargetHp: BattlePlanHpRange,
  nextTargetHp: BattlePlanHpRange,
): void {
  const {
    generation,
    stepEvents,
    effectiveAbility,
    getTypes,
    typesById,
    typeOverridesById,
  } = state;
  const actingCombatant = activeEntry.combatant;
  const actor = action.actor;
  const targetActor = actor === 'attacker' ? 'defender' : 'attacker';
  if (
    action.move.name === 'Leech Seed' &&
    !targetCombatant.types.includes('Grass')
  ) {
    const sideKey =
      targetActor === 'attacker' ? 'attackerSide' : 'defenderSide';
    if (!state.currentField[sideKey].isProtected && nextTargetHp.max > 0) {
      state.currentField = {
        ...state.currentField,
        [sideKey]: { ...state.currentField[sideKey], isSeeded: true },
      };
    }
  }
  if (action.move.name === 'Sticky Web' && generation >= 6) {
    const bounced =
      targetCombatant.ability === 'Magic Bounce' &&
      !['Mold Breaker', 'Teravolt', 'Turboblaze'].includes(
        actingCombatant.ability ?? '',
      );
    const affectedActor = bounced ? actor : targetActor;
    const sideKey =
      affectedActor === 'attacker' ? 'attackerSide' : 'defenderSide';
    state.currentField = {
      ...state.currentField,
      [sideKey]: { ...state.currentField[sideKey], isStickyWeb: true },
    };
  }
  if (action.move.name === 'Soak' && generation >= 5 && !action.move.useMax) {
    const targetSide =
      targetActor === 'attacker' ? 'attackerSide' : 'defenderSide';
    const soakFailure = state.currentField[targetSide].isProtected
      ? 'blocked by Protect'
      : targetEntry.combatant.isTerastallized
        ? 'the target has Terastallized'
        : ['Multitype', 'RKS System'].includes(
              effectiveAbility(targetEntry) ?? '',
            )
          ? 'the target cannot have its type changed'
          : getTypes(targetEntry).length === 1 &&
              getTypes(targetEntry)[0] === 'Water'
            ? 'the target is already pure Water-type'
            : undefined;
    if (soakFailure) {
      stepEvents.push(
        `${targetEntry.label}: Soak failed because ${soakFailure}`,
      );
    } else if (resolvedTargetHp.max > 0) {
      typesById.set(targetEntry.id, ['Water']);
      typeOverridesById.set(targetEntry.id, ['Water']);
      stepEvents.push(
        `${targetEntry.label}: changed to pure Water-type from Soak`,
      );
    }
  }
}
