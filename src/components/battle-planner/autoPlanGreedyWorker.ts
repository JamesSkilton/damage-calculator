/// <reference lib="webworker" />

import {
  buildFullAutoPlan,
  type FullAutoPlanInput,
} from 'adapters/autoPlanGreedy';
import type { AutoPlanGreedyWorkerMessage } from './autoPlanGreedyWorkerMessages';

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = (event: MessageEvent<FullAutoPlanInput>) => {
  const send = (message: AutoPlanGreedyWorkerMessage) =>
    scope.postMessage(message);
  try {
    send({ type: 'result', plan: buildFullAutoPlan(event.data) });
  } catch (error) {
    send({
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
