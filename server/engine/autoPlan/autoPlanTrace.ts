import type { AutoPlanDecisionTraceEntry } from './autoPlan.types';

export function appendDecisionTrace(
  target: AutoPlanDecisionTraceEntry[],
  entries: readonly AutoPlanDecisionTraceEntry[] | undefined,
): void {
  if (!entries) return;
  for (const entry of entries) target.push(entry);
}

export function lowestTraceHp(
  entries: readonly AutoPlanDecisionTraceEntry[] | undefined,
): number | undefined {
  let lowest: number | undefined;
  for (const entry of entries ?? []) {
    if (entry.lowestSimulatedHp === undefined) continue;
    lowest =
      lowest === undefined
        ? entry.lowestSimulatedHp
        : Math.min(lowest, entry.lowestSimulatedHp);
  }
  return lowest;
}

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
