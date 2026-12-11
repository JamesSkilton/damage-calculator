import type { AutoPlanProgress, AutoPlanResult } from 'adapters/autoPlan';

export type AutoPlanProvisionalPlan = Pick<
  AutoPlanResult,
  | 'actions'
  | 'itemChanges'
  | 'startingAttackerId'
  | 'safetyTierAchieved'
  | 'conditionalPlan'
>;

export type AutoPlanWorkerMessage =
  | { type: 'progress'; progress: AutoPlanProgress }
  | { type: 'candidate'; plan: AutoPlanProvisionalPlan }
  | { type: 'result'; plan: AutoPlanResult }
  | { type: 'error'; message: string };
