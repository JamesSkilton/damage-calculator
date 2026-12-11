import { expect, it } from 'vitest';
import type { AutoPlanDecisionTraceEntry } from './autoPlan.types';
import { appendDecisionTrace, lowestTraceHp } from './autoPlanTrace';

it('retains and scores a decision trace too large to pass as function arguments', () => {
  const entry: AutoPlanDecisionTraceEntry = {
    decision: 'matchup',
    option: 'candidate',
    cost: 0,
    status: 'considered',
    reason: 'Considered during the search.',
    lowestSimulatedHp: 10,
  };
  const entries = Array.from({ length: 150_000 }, () => entry);
  entries[100_000] = { ...entry, lowestSimulatedHp: 3 };
  entries[149_999] = { ...entry, lowestSimulatedHp: undefined };
  const combined: AutoPlanDecisionTraceEntry[] = [];

  appendDecisionTrace(combined, entries);

  expect(combined).toHaveLength(150_000);
  expect(combined[100_000]).toEqual(entries[100_000]);
  expect(combined[149_999]).toEqual(entries[149_999]);
  expect(lowestTraceHp(combined)).toBe(3);
  expect(lowestTraceHp([])).toBeUndefined();
});
