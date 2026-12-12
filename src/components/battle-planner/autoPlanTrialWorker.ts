/// <reference lib="webworker" />

import { buildFullAutoPlanAtSafety } from 'adapters/autoPlan/autoPlanBattleSearch';
import {
  fullPlanItemChoices,
  fullPlanSearchNodes,
  fullPlanSearchCosts,
} from 'adapters/autoPlan/autoPlanResultMetadata';
import { setAutoPlanActionIdNamespace } from 'adapters/autoPlan/autoPlanActions';
import type {
  AutoPlanTrialWorkerMessage,
  AutoPlanTrialWorkerRequest,
} from './autoPlanTrialWorkerMessages';
import { serializeItemLoadoutChoices } from './autoPlanTrialWorkerMessages';

const scope = self as unknown as DedicatedWorkerGlobalScope;
let runId: string | undefined;

scope.onmessage = (event: MessageEvent<AutoPlanTrialWorkerRequest>) => {
  const request = event.data;
  if (request.type === 'init') {
    runId = request.runId;
    scope.postMessage({
      type: 'ready',
      runId,
    } satisfies AutoPlanTrialWorkerMessage);
    return;
  }
  if (request.runId !== runId) return;
  try {
    setAutoPlanActionIdNamespace(request.namespace);
    const plan = buildFullAutoPlanAtSafety(
      request.input,
      request.searchNodeBudget,
      new Map(request.assignment),
      new Map(request.choices),
    );
    const choices = fullPlanItemChoices.get(plan);
    scope.postMessage({
      type: 'result',
      runId: request.runId,
      sequence: request.sequence,
      plan,
      searchCost: fullPlanSearchCosts.get(plan),
      searchNodes: fullPlanSearchNodes.get(plan),
      itemChoices: choices ? serializeItemLoadoutChoices(choices) : undefined,
    } satisfies AutoPlanTrialWorkerMessage);
  } catch (error) {
    scope.postMessage({
      type: 'error',
      runId: request.runId,
      sequence: request.sequence,
      message: error instanceof Error ? error.message : String(error),
    } satisfies AutoPlanTrialWorkerMessage);
  }
};
