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

function createBattlePlanRunner(input: BattlePlanInput) {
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
        createBattlePlanBerryEffects(state),
      );
    }

    if (action.type === 'switch' && state.chargingMoves.has(activeEntry.id)) {
      if (
        state.maxHpById.has(activeEntry.id) &&
        state.getHp(activeEntry).max === 0
      ) {
        state.chargingMoves.delete(activeEntry.id);
      } else {
        return {
          action,
          damage: createHpRange(0, 0),
          cumulativeDamage: state.cumulativeDamage,
          attackerHp: state.attackerHp,
          defenderHp: state.defenderHp,
          targetHp: state.getHp(targetEntry),
          targetMaxHp: state.maxHpById.get(targetEntry.id) ?? 0,
          isKo: false,
          error: `${activeEntry.label} must finish its two-turn move before switching.`,
        };
      }
    }

    const setField = (field: BattlePlanInput['field']) => {
      state.currentField = field;
    };
    const step =
      action.type === 'end-turn'
        ? resolveBattlePlanEndTurn(
            state,
            createBattlePlanBerryEffects(state),
            action,
            activeEntry,
          )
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
    if (action.type === 'end-turn' && !step.error) state.nextTurn();
    return step;
  };

  const step = (action: BattlePlanAction) => {
    state.stepEvents = [];
    state.stepHealing = [];
    if (action.type === 'move' && action.pokemonId) {
      if (state.activeIds[action.actor] !== action.pokemonId) {
        const active = state.getActiveEntry(action.actor);
        if (
          active &&
          state.chargingMoves.has(active.id) &&
          (!state.maxHpById.has(active.id) || state.getHp(active).max > 0)
        ) {
          return snapshotBattlePlanStep(state, {
            action,
            damage: createHpRange(0, 0),
            cumulativeDamage: state.cumulativeDamage,
            attackerHp: state.attackerHp,
            defenderHp: state.defenderHp,
            targetHp: createHpRange(0, 0),
            targetMaxHp: 0,
            isKo: false,
            error: `${active.label} must finish its two-turn move before switching.`,
          });
        }
        state.clearTrapsOnSwitch(state.activeIds[action.actor]);
      }
      state.activeIds[action.actor] = action.pokemonId;
    }
    const result = resolve(action);
    for (const actor of ['attacker', 'defender'] as const) {
      const active = state.getActiveEntry(actor);
      if (
        active &&
        state.maxHpById.has(active.id) &&
        state.getHp(active).max === 0
      )
        state.chargingMoves.delete(active.id);
    }
    return snapshotBattlePlanStep(state, result);
  };
  return { step, partyState: () => snapshotBattlePlanParty(state) };
}

export function runBattlePlan(
  input: BattlePlanInput,
  capturePartyState: boolean,
): {
  results: BattlePlanStepResult[];
  partyState: BattlePlanPartyState;
} {
  const runner = createBattlePlanRunner(input);
  return {
    results: input.actions.map(runner.step),
    partyState: capturePartyState ? runner.partyState() : {},
  };
}

export function createBattlePlanResultSimulator(input: BattlePlanInput) {
  let runner = createBattlePlanRunner(input);
  let previousActions: readonly BattlePlanAction[] = [];
  let previousResults: BattlePlanStepResult[] = [];
  return (actions: readonly BattlePlanAction[]): BattlePlanStepResult[] => {
    // Tactical search shares immutable action objects between related lines.
    const extendsPrevious =
      actions.length >= previousActions.length &&
      previousActions.every((action, index) => action === actions[index]);
    if (!extendsPrevious) {
      runner = createBattlePlanRunner(input);
      previousActions = [];
      previousResults = [];
    }
    const results = [
      ...previousResults,
      ...actions.slice(previousActions.length).map(runner.step),
    ];
    previousActions = [...actions];
    previousResults = [...results];
    return results;
  };
}
