import type { AutoPlanResult, FullAutoPlanInput } from 'adapters/autoPlan';
import type { BattleCombatant } from 'domain/index';
import type { BattlePlanAction, BattlePlanStepResult } from 'domain/battlePlan';

export interface AutoPlanAttempt {
  fightName?: string;
  input: FullAutoPlanInput;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  result?: AutoPlanResult;
  error?: string;
}

export function formatPlanDiagnostic({
  fightName,
  input,
  attacker,
  defender,
  actions,
  results,
  attempt,
  includeDetails,
}: {
  fightName?: string;
  input: FullAutoPlanInput;
  attacker: BattleCombatant;
  defender: BattleCombatant;
  actions: readonly BattlePlanAction[];
  results: readonly BattlePlanStepResult[];
  attempt?: AutoPlanAttempt;
  includeDetails: boolean;
}): string {
  const result = attempt?.result;
  const { decisionTrace, conditionalPlan, ...resultSummary } = result ?? {};
  return JSON.stringify(
    {
      format: 'battle-plan-diagnostic-v1',
      fightName,
      currentBattle: {
        input,
        attacker,
        defender,
        actions,
        results: results.map((step) => ({
          actionId: step.action.id,
          activePokemonId: step.activePokemonId,
          damage: step.damage,
          attackerHp: step.attackerHp,
          defenderHp: step.defenderHp,
          maxHp: step.maxHp,
          residual: step.residual,
          healing: step.healing,
          itemEvents: step.itemEvents,
          statuses: step.statuses,
          items: step.items,
          boosts: step.boosts,
          flinched: step.flinched,
          error: step.error,
        })),
      },
      lastAutoPlan: attempt
        ? {
            fightName: attempt.fightName,
            input: attempt.input,
            status: attempt.status,
            error: attempt.error,
            result: result
              ? {
                  ...resultSummary,
                  itemChanges: Object.fromEntries(
                    Object.entries(result.itemChanges).map(([id, item]) => [
                      id,
                      item ?? null,
                    ]),
                  ),
                  decisionTraceCount: decisionTrace?.length ?? 0,
                  detailsIncluded: includeDetails,
                  ...(includeDetails ? { decisionTrace, conditionalPlan } : {}),
                }
              : undefined,
          }
        : null,
    },
    null,
    2,
  );
}
