/** Scores the planner against saved lines it has missed before. */
import type { BattlePlanAction } from 'domain/battlePlan';
import type { AutoPlanProgress, FullAutoPlanInput } from './autoPlan.types';
import { createLineFollower, lineSteps } from './autoPlanFollow';
import { buildFullAutoPlan } from './autoPlanWholeBattle';

export interface CaseResult {
  /** A complete plan at the requested safety tier, whether or not it is the saved line. */
  found: boolean;
  /** The plan makes the same moves and switches as the saved line. */
  matched: boolean;
}

export function evaluateCase(
  input: FullAutoPlanInput,
  actions: readonly BattlePlanAction[],
  onProgress?: (progress: AutoPlanProgress) => void,
): CaseResult {
  const plan = buildFullAutoPlan(input, onProgress, undefined, {
    requestedSafetyOnly: true,
  });
  const found =
    plan.outcome !== 'no-ko' &&
    plan.safetyTierAchieved === (input.safety ?? 'any');
  const leadId = plan.startingAttackerId ?? input.attackerRosterId;
  const follower = createLineFollower(
    actions,
    input.attackerRosterId,
    (id) => id,
  );
  return {
    found,
    matched:
      found &&
      lineSteps(plan.actions).length === follower.steps.length &&
      follower.depth(plan.actions, leadId) === follower.steps.length,
  };
}

export function compareCase(
  result: CaseResult,
  baseline: CaseResult | undefined,
): 'new' | 'gained' | 'lost' | 'same' {
  if (!baseline) return 'new';
  if (result.found === baseline.found) return 'same';
  return result.found ? 'gained' : 'lost';
}
