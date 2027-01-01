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

function summarizeBeamPruning(result: AutoPlanResult) {
  const groups = new Map<
    string,
    {
      count: number;
      decision: string;
      option: string;
      example: NonNullable<
        AutoPlanResult['decisionTrace']
      >[number]['beamPruning'];
    }
  >();
  for (const entry of result.decisionTrace ?? []) {
    const beam = entry.beamPruning;
    if (!beam) continue;
    const key = JSON.stringify([
      beam.safety,
      beam.width,
      beam.cause,
      beam.candidate.leadId,
      beam.candidate.attackerId,
      beam.candidate.defenderId,
      entry.option,
    ]);
    const group = groups.get(key);
    if (group) group.count++;
    else {
      groups.set(key, {
        count: 1,
        decision: entry.decision,
        option: entry.option,
        example: beam,
      });
    }
  }
  return [...groups.values()];
}

function summarizeLeadSelection(result: AutoPlanResult) {
  const groups = new Map<
    string,
    {
      count: number;
      example: NonNullable<
        AutoPlanResult['decisionTrace']
      >[number]['leadSelection'];
    }
  >();
  for (const entry of result.decisionTrace ?? []) {
    const selection = entry.leadSelection;
    if (!selection) continue;
    const key = JSON.stringify([
      selection.safety,
      selection.candidateId,
      selection.selectedId,
      selection.leadLocked,
    ]);
    const group = groups.get(key);
    if (group) group.count++;
    else groups.set(key, { count: 1, example: selection });
  }
  return [...groups.values()];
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
  expectedOutcome,
  referencePlanNotes,
}: {
  fightName?: string;
  input: FullAutoPlanInput;
  attacker: BattleCombatant;
  defender: BattleCombatant;
  actions: readonly BattlePlanAction[];
  results: readonly BattlePlanStepResult[];
  attempt?: AutoPlanAttempt;
  includeDetails: boolean;
  expectedOutcome?: 'win' | 'specific-line';
  referencePlanNotes?: string;
}): string {
  const result = attempt?.result;
  const { decisionTrace, conditionalPlan, ...resultSummary } = result ?? {};
  const referenceNotes = referencePlanNotes?.trim();
  return JSON.stringify(
    {
      format: 'battle-plan-diagnostic-v1',
      fightName,
      analysisRequest: {
        purpose: 'diagnose-auto-planner-shortfall',
        expectedOutcome: expectedOutcome ?? 'unspecified',
        referencePlan:
          actions.length > 0
            ? {
                source: 'current-edited-line',
                actionCount: actions.length,
                actions,
                notes: referenceNotes || undefined,
              }
            : {
                source: 'current-edited-line',
                actionCount: 0,
                actions: [],
                notes: referenceNotes || undefined,
              },
        comparison:
          attempt?.status === 'completed' && result
            ? {
                referenceLineIsAvailable: actions.length > 0,
                autoPlanOutcome: result.outcome,
                autoPlanTurns: result.turns,
                autoPlanStartingAttackerId: result.startingAttackerId,
                autoPlanRemainingOpponentIds: result.remainingOpponentIds,
                autoPlanBossOpponentId: result.bossOpponentId,
                autoPlanSafetyTierAchieved: result.safetyTierAchieved,
                autoPlanNotes: result.notes,
                autoPlanRiskSources: result.riskSources,
              }
            : {
                referenceLineIsAvailable: actions.length > 0,
                autoPlanStatus: attempt?.status ?? 'not-run',
                autoPlanError: attempt?.error,
              },
      },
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
            rosterLabels: Object.fromEntries(
              [
                ...attempt.input.attackerRoster,
                ...attempt.input.defenderRoster,
              ].map((entry) => [entry.id, entry.label]),
            ),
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
                  beamPruningSummary: summarizeBeamPruning(result),
                  leadSelectionSummary: summarizeLeadSelection(result),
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
