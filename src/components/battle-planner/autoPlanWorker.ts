/// <reference lib="webworker" />

import {
  buildFullAutoPlanParallel,
  type FullAutoPlanInput,
} from 'adapters/autoPlan';
import { setAutoPlanActionIdNamespace } from 'adapters/autoPlan/autoPlanActions';
import type { AutoPlanWorkerMessage } from './autoPlanWorkerMessages';
import { createAutoPlanTrialPool } from './autoPlanTrialPool';

const scope = self as unknown as DedicatedWorkerGlobalScope;
let runCounter = 0;
let activeRunId: string | undefined;
let activePool: ReturnType<typeof createAutoPlanTrialPool> | undefined;

scope.onmessage = (event: MessageEvent<FullAutoPlanInput>) => {
  activePool?.dispose();
  const runId = `${Date.now()}-${++runCounter}-${crypto.randomUUID?.() ?? Math.random().toString(36).slice(2)}`;
  activeRunId = runId;
  setAutoPlanActionIdNamespace(runId);
  const pool = createAutoPlanTrialPool(runId);
  activePool = pool;
  const send = (message: AutoPlanWorkerMessage) => {
    if (activeRunId === runId) scope.postMessage(message);
  };
  void buildFullAutoPlanParallel(
    event.data,
    pool.runTrials,
    (progress) => send({ type: 'progress', progress }),
    (candidate) =>
      send({
        type: 'candidate',
        plan: {
          actions: candidate.actions,
          itemChanges: candidate.itemChanges,
          startingAttackerId: candidate.startingAttackerId,
          safetyTierAchieved: candidate.safetyTierAchieved,
          conditionalPlan: candidate.conditionalPlan,
        },
      }),
  )
    .then((plan) => send({ type: 'result', plan }))
    .catch((error: unknown) =>
      send({
        type: 'error',
        message: error instanceof Error ? error.message : String(error),
      }),
    )
    .finally(() => {
      pool.dispose();
      if (activePool === pool) activePool = undefined;
    });
};
