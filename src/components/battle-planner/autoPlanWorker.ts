/// <reference lib="webworker" />

import { buildFullAutoPlan, type FullAutoPlanInput } from 'adapters/autoPlan';
import type { AutoPlanWorkerMessage } from './autoPlanWorkerMessages';

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = (event: MessageEvent<FullAutoPlanInput>) => {
  const send = (message: AutoPlanWorkerMessage) => scope.postMessage(message);
  try {
    const plan = buildFullAutoPlan(event.data, (progress) =>
      send({ type: 'progress', progress }),
    );
    send({ type: 'result', plan });
  } catch (error) {
    send({
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
