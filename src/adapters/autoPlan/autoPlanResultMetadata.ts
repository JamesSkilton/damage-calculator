import type { BattleCost, ItemLoadoutChoices } from './autoPlanCandidates';

export const fullPlanSearchCosts = new WeakMap<object, BattleCost>();
export const fullPlanItemChoices = new WeakMap<object, ItemLoadoutChoices>();
export const fullPlanLoadoutBudgetReached = new WeakMap<object, number>();
export const fullPlanSearchNodes = new WeakMap<object, number>();
