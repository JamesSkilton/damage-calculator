import type { AutoPlanDecisionTraceEntry } from './autoPlan.types';

export function recordDecision(
  trace: AutoPlanDecisionTraceEntry[] | undefined,
  decision: string,
  option: string,
  cost: number,
  lowestSimulatedHp: number | undefined,
  status: AutoPlanDecisionTraceEntry['status'],
  reason: string,
): AutoPlanDecisionTraceEntry | undefined {
  if (!trace) return undefined;
  const entry: AutoPlanDecisionTraceEntry = {
    decision,
    option,
    cost,
    lowestSimulatedHp,
    status,
    reason,
  };
  trace.push(entry);
  return entry;
}
