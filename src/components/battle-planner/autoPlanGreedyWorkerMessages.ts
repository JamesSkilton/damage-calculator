import type { AutoPlanResult } from 'adapters/autoPlanGreedy';

export type AutoPlanGreedyWorkerMessage =
  | { type: 'result'; plan: AutoPlanResult }
  | { type: 'error'; message: string };
