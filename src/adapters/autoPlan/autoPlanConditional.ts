import type { AutoPlanConditionalPlan } from './autoPlan.types';
import type { AutoPlanLine } from './autoPlanHp';
import type { BattleState } from './autoPlanState';
import { lastDefenderHp, lowestAttackerHp } from './autoPlanCandidates';

export function conditionalOutcomesCompatible(
  lines: readonly AutoPlanLine[],
): boolean {
  if (lines.length < 2) return true;
  const representative = [...lines].sort(
    (a, b) =>
      (lowestAttackerHp(a) ?? 0) - (lowestAttackerHp(b) ?? 0) ||
      lastDefenderHp(b) - lastDefenderHp(a),
  )[0]!;
  const representativeEnd = representative.results.at(-1);
  if (!representativeEnd) return false;
  for (const line of lines) {
    const end = line.results.at(-1);
    if (
      !end ||
      JSON.stringify(end.statuses) !==
        JSON.stringify(representativeEnd.statuses) ||
      JSON.stringify(end.items) !== JSON.stringify(representativeEnd.items) ||
      JSON.stringify(end.boosts) !== JSON.stringify(representativeEnd.boosts) ||
      JSON.stringify(end.types) !== JSON.stringify(representativeEnd.types) ||
      JSON.stringify(end.field) !== JSON.stringify(representativeEnd.field) ||
      end.attackerHp.min < representativeEnd.attackerHp.min
    ) {
      return false;
    }
  }
  return true;
}

export function conditionalBattleStatesCompatible(
  states: readonly BattleState[],
): boolean {
  if (states.length < 2) return true;
  const representative = states.find((candidate) =>
    states.every((state) =>
      [...state.hp].every(([id, hp]) => (candidate.hp.get(id) ?? 0) <= hp),
    ),
  );
  if (!representative) return false;
  const representativeEnd = representative.results.at(-1);
  if (!representativeEnd) return false;
  return states.every((state) => {
    const end = state.results.at(-1);
    return (
      !!end &&
      JSON.stringify(end.statuses) ===
        JSON.stringify(representativeEnd.statuses) &&
      JSON.stringify(end.items) === JSON.stringify(representativeEnd.items) &&
      JSON.stringify(end.boosts) === JSON.stringify(representativeEnd.boosts) &&
      JSON.stringify(end.types) === JSON.stringify(representativeEnd.types) &&
      JSON.stringify(end.field) === JSON.stringify(representativeEnd.field)
    );
  });
}

export function appendConditionalContinuation(
  policy: AutoPlanConditionalPlan,
  continuation: AutoPlanConditionalPlan,
): AutoPlanConditionalPlan {
  return {
    ...policy,
    responses: policy.responses.map((response) => ({
      ...response,
      ...(response.next
        ? { next: appendConditionalContinuation(response.next, continuation) }
        : { next: continuation }),
    })),
  };
}
