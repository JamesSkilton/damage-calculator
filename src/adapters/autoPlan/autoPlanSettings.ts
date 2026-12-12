export const DEFAULT_FULL_PLAN_SEARCH_NODES = 1500;

export function resolveFullPlanSearchBudget(budget?: number): number {
  if (budget === undefined) return DEFAULT_FULL_PLAN_SEARCH_NODES;
  if (!Number.isSafeInteger(budget) || budget < 1)
    throw new RangeError('The search budget must be a positive whole number.');
  return budget;
}
