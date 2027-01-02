/**
 * Checks every decision of a hand-built line, not only the first one the search
 * drops: each is searched for one step from the line's own position.
 */
import type { BattlePlanAction } from 'domain/battlePlan';
import type { FullAutoPlanInput } from './autoPlan.types';
import { buildFullAutoPlanAtSafety } from './autoPlanBattleSearch';
import {
  createLineFollower,
  followLine,
  lineSteps,
  type LineStep,
} from './autoPlanFollow';

export interface DecisionCheck {
  step: LineStep;
  description: string;
  kept: boolean;
  unspecified: boolean;
  notes: { message: string; count: number }[];
}

/** The line's actions up to the start of the given turn. */
function historyBefore(actions: readonly BattlePlanAction[], turn: number) {
  let ended = 0;
  let length = 0;
  while (ended < turn - 1 && length < actions.length)
    if (actions[length++]!.type === 'end-turn') ended++;
  return actions.slice(0, length);
}

export function checkLineDecisions(
  input: FullAutoPlanInput,
  actions: readonly BattlePlanAction[],
  searchNodeBudget: number,
  onCheck?: (check: DecisionCheck) => void,
): DecisionCheck[] {
  const label = (id: string) =>
    input.attackerRoster.find((entry) => entry.id === id)?.label ?? id;
  return lineSteps(actions).map((step, index) => {
    if (step.kind === 'move' && !step.choice) {
      const check = {
        step,
        description: '(no move recorded)',
        kept: false,
        unspecified: true,
        notes: [],
      };
      onCheck?.(check);
      return check;
    }
    const history = historyBefore(actions, step.turn);
    const follower = createLineFollower(
      actions,
      input.attackerRosterId,
      label,
      {
        index,
        historyLength: history.length,
      },
    );
    followLine(follower, () =>
      buildFullAutoPlanAtSafety(
        history.length
          ? {
              ...input,
              lockStartingAttacker: true,
              continuationActions: history,
              // Without this, Pokémon the line has not used yet cannot come in.
              allowContinuationSetupChanges: true,
            }
          : input,
        searchNodeBudget,
        new Map(),
        new Map(),
      ),
    );
    const { kept, notes } = follower.report();
    const check = {
      step,
      description: follower.describe(step),
      kept: kept > index,
      unspecified: false,
      notes: [...(notes.get(index) ?? [])].map(([message, count]) => ({
        message,
        count,
      })),
    };
    onCheck?.(check);
    return check;
  });
}
