import { parentPort } from 'node:worker_threads';
import { buildFullAutoPlanAtSafety } from 'engine/autoPlan/autoPlanBattleSearch';
import { setAutoPlanActionIdNamespace } from 'engine/autoPlan/autoPlanActions';
import {
  fullPlanItemChoices,
  fullPlanSearchCosts,
} from 'engine/autoPlan/autoPlanResultMetadata';
import type { FullAutoPlanInput, AutoPlanResult } from 'engine/autoPlan';
import type {
  BattleCost,
  ItemLoadoutChoices,
} from 'engine/autoPlan/autoPlanCandidates';

interface TrialRequest {
  runId: string;
  namespace: string;
  input: FullAutoPlanInput;
  searchNodeBudget: number;
  assignment: readonly [string, string | undefined][];
  choices: readonly [string, readonly (string | undefined)[]][];
}

if (!parentPort) throw new Error('Auto-plan worker requires a worker parent.');

parentPort.on('message', (request: TrialRequest) => {
  try {
    setAutoPlanActionIdNamespace(request.namespace);
    const assignment = new Map(request.assignment);
    const choices: ItemLoadoutChoices = new Map(
      request.choices.map(([id, items]) => [id, [...items]]),
    );
    const plan: AutoPlanResult = buildFullAutoPlanAtSafety(
      request.input,
      request.searchNodeBudget,
      assignment,
      choices,
    );
    const searchCost = fullPlanSearchCosts.get(plan) as BattleCost | undefined;
    const itemChoices = fullPlanItemChoices.get(plan);
    parentPort!.postMessage({
      runId: request.runId,
      plan,
      searchCost,
      itemChoices: itemChoices ? [...itemChoices].map(([id, items]) => [id, [...items]]) : undefined,
    });
  } catch (error) {
    parentPort!.postMessage({
      runId: request.runId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
