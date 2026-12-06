import type { AutoPlanProgress, AutoPlanResult } from 'adapters/autoPlan';

export type AutoPlanWorkerMessage =
  | { type: 'progress'; progress: AutoPlanProgress }
  | { type: 'result'; plan: AutoPlanResult }
  | { type: 'error'; message: string };
