import type { AutoPlanResult } from 'engine/autoPlanGreedy';

export type AutoPlanGreedyWorkerMessage =
  | { type: 'result'; plan: AutoPlanResult }
  | { type: 'error'; message: string };
