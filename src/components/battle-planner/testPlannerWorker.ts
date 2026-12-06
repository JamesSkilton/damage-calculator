import { buildFullAutoPlan, type FullAutoPlanInput } from 'adapters/autoPlan';
import type { AutoPlanWorkerMessage } from './autoPlanWorkerMessages';

export class TestPlannerWorker {
  onmessage: ((event: MessageEvent<AutoPlanWorkerMessage>) => void) | null =
    null;
  private terminated = false;

  postMessage(input: FullAutoPlanInput) {
    queueMicrotask(() => {
      if (!this.terminated) {
        this.onmessage?.({
          data: { type: 'result', plan: buildFullAutoPlan(input) },
        } as MessageEvent<AutoPlanWorkerMessage>);
      }
    });
  }

  terminate() {
    this.terminated = true;
  }
}
