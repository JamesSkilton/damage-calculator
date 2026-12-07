import type {
  BattlePlanInput,
  BattlePlanPartyState,
  BattlePlanStepResult,
} from 'domain/battlePlan';
import { runBattlePlan } from './battlePlan/battlePlanSimulation';

export { replaceActivePokemonInPlanSegment } from './battlePlan/battlePlanActions';
export { healBattlePlanParty } from './battlePlan/battlePlanParty';

export function buildBattlePlanResults(
  input: BattlePlanInput,
): BattlePlanStepResult[] {
  return runBattlePlan(input, false).results;
}

export function simulateBattlePlan(input: BattlePlanInput): {
  results: BattlePlanStepResult[];
  partyState: BattlePlanPartyState;
} {
  return runBattlePlan(input, true);
}
