import type { AutoPlanConditionalPlan } from './autoPlan.types';
import type { AutoPlanLine } from './autoPlanHp';
import type { BattleState } from './autoPlanState';
import type { BattlePlanAction } from 'domain/battlePlan';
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
      JSON.stringify(end.heldItems) !==
        JSON.stringify(representativeEnd.heldItems) ||
      JSON.stringify(end.eatenBerries) !==
        JSON.stringify(representativeEnd.eatenBerries) ||
      JSON.stringify(end.unburdenActive) !==
        JSON.stringify(representativeEnd.unburdenActive) ||
      JSON.stringify(end.boosts) !== JSON.stringify(representativeEnd.boosts) ||
      JSON.stringify(end.types) !== JSON.stringify(representativeEnd.types) ||
      JSON.stringify(end.chargingMoves) !== JSON.stringify(representativeEnd.chargingMoves) ||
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
      state.attackerId === representative.attackerId &&
      state.defenderId === representative.defenderId &&
      state.attackerFirstTurnOut === representative.attackerFirstTurnOut &&
      state.defenderFirstTurnOut === representative.defenderFirstTurnOut &&
      JSON.stringify([...state.fainted].sort()) ===
        JSON.stringify([...representative.fainted].sort()) &&
      JSON.stringify(end.statuses) ===
        JSON.stringify(representativeEnd.statuses) &&
      JSON.stringify(end.items) === JSON.stringify(representativeEnd.items) &&
      JSON.stringify(end.heldItems) ===
        JSON.stringify(representativeEnd.heldItems) &&
      JSON.stringify(end.eatenBerries) ===
        JSON.stringify(representativeEnd.eatenBerries) &&
      JSON.stringify(end.unburdenActive) ===
        JSON.stringify(representativeEnd.unburdenActive) &&
      JSON.stringify(end.boosts) === JSON.stringify(representativeEnd.boosts) &&
      JSON.stringify(end.types) === JSON.stringify(representativeEnd.types) &&
      JSON.stringify(end.chargingMoves) === JSON.stringify(representativeEnd.chargingMoves) &&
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

export function appendConditionalActions(
  policy: AutoPlanConditionalPlan,
  actions: readonly BattlePlanAction[],
): AutoPlanConditionalPlan {
  return {
    ...policy,
    responses: policy.responses.map((response) =>
      response.next
        ? {
            ...response,
            next: appendConditionalActions(response.next, actions),
          }
        : { ...response, actions: [...response.actions, ...actions] },
    ),
  };
}

export function attachConditionalContinuations(
  policy: AutoPlanConditionalPlan,
  continuations: ReadonlyMap<
    string,
    {
      actions: readonly BattlePlanAction[];
      next?: AutoPlanConditionalPlan;
    }
  >,
  prefix: readonly BattlePlanAction[] = [],
): AutoPlanConditionalPlan | undefined {
  const responses: AutoPlanConditionalPlan['responses'][number][] = [];
  for (const response of policy.responses) {
    const actions = [...prefix, ...response.actions];
    if (response.next) {
      const next = attachConditionalContinuations(
        response.next,
        continuations,
        actions,
      );
      if (!next) return undefined;
      responses.push({ ...response, next });
    } else {
      const continuation = continuations.get(
        JSON.stringify(actions.map((action) => action.id)),
      );
      if (!continuation) return undefined;
      responses.push({
        ...response,
        actions: [...response.actions, ...continuation.actions],
        ...(continuation.next ? { next: continuation.next } : {}),
      });
    }
  }
  return { ...policy, responses };
}
