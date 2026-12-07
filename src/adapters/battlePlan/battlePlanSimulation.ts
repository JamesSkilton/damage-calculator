import type {
  BattlePlanAction,
  BattlePlanInput,
  BattlePlanPartyState,
  BattlePlanStepResult,
} from 'domain/battlePlan';
import { createBattlePlanBerryEffects } from './battlePlanBerryEffects';
import { resolveBattlePlanEndTurn } from './battlePlanEndTurn';
import { resolveBattlePlanStateAction } from './battlePlanStateAction';
import { resolveBattlePlanSwitchAction } from './battlePlanSwitchAction';
import { resolveBattlePlanMove } from './battlePlanMove';
import { createBattlePlanState } from './battlePlanState';
import {
  snapshotBattlePlanParty,
  snapshotBattlePlanStep,
} from './battlePlanSnapshot';
import { createHpRange, type ResolvedBattlePlanStep } from './battlePlanShared';

export function runBattlePlan(
  input: BattlePlanInput,
  capturePartyState: boolean,
): {
  results: BattlePlanStepResult[];
  partyState: BattlePlanPartyState;
} {
  const state = createBattlePlanState(input);
  const resolve = (action: BattlePlanAction): ResolvedBattlePlanStep => {
    const activeEntry = state.getActiveEntry(action.actor);
    const targetEntry = state.getActiveEntry(
      action.actor === 'attacker' ? 'defender' : 'attacker',
    );
    if (!activeEntry || !targetEntry) {
      return {
        action,
        damage: createHpRange(0, 0),
        cumulativeDamage: state.cumulativeDamage,
        attackerHp: state.attackerHp,
        defenderHp: state.defenderHp,
        targetHp: createHpRange(0, 0),
        targetMaxHp: 0,
        isKo: false,
        error: 'Unable to resolve active Pokemon',
      };
    }

    const berryEffects = createBattlePlanBerryEffects({
      ...state,
      getField: () => state.currentField,
    });
    if (action.type === 'end-turn' && action.replacement) {
      state.flinchedIds.clear();
      return {
        action,
        damage: createHpRange(0, 0),
        cumulativeDamage: state.cumulativeDamage,
        attackerHp: state.attackerHp,
        defenderHp: state.defenderHp,
        targetHp: state.defenderHp,
        targetMaxHp:
          state.maxHpById.get(state.getActiveEntry('defender')!.id) ?? 0,
        isKo: false,
        activePokemonId: activeEntry.id,
        activePokemonLabel: activeEntry.label,
      };
    }

    if (action.type === 'move') {
      return resolveBattlePlanMove(
        state,
        action,
        activeEntry,
        targetEntry,
        berryEffects,
      );
    }

    const setField = (field: BattlePlanInput['field']) => {
      state.currentField = field;
    };
    const step =
      action.type === 'end-turn'
        ? resolveBattlePlanEndTurn({
            ...state,
            ...berryEffects,
            action,
            activeEntry,
          })
        : action.type === 'state'
          ? resolveBattlePlanStateAction({
              ...state,
              action,
              activeEntry,
              setField,
            })
          : resolveBattlePlanSwitchAction({
              ...state,
              action,
              activeEntry,
              targetEntry,
              setField,
            });
    state.attackerHp = step.attackerHp;
    state.defenderHp = step.defenderHp;
    return step;
  };

  const results = input.actions.map((action) => {
    state.stepEvents = [];
    state.stepHealing = [];
    if (action.type === 'move' && action.pokemonId) {
      if (state.activeIds[action.actor] !== action.pokemonId) {
        state.clearTrapsOnSwitch(state.activeIds[action.actor]);
      }
      state.activeIds[action.actor] = action.pokemonId;
    }
    return snapshotBattlePlanStep(state, resolve(action));
  });
  return {
    results,
    partyState: capturePartyState ? snapshotBattlePlanParty(state) : {},
  };
}
