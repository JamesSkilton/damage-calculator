import type {
  AutoPlanDecisionTraceEntry,
  AutoPlanInput,
  AutoPlanResult,
  AutoPlanSafety,
} from './autoPlan/autoPlan.types';
import { safetyTierLabel, unknownOpponentInfo } from './autoPlan/autoPlanMoves';
import {
  accuracyNotes,
  faintProbabilityNote,
  getRiskSourcesFromResults,
  getRiskSourcesFromTrace,
  opponentMoveSelectionNote,
} from './autoPlan/autoPlanNotes';
import { planSegment } from './autoPlan/autoPlanTactical';

export type {
  AutoPlanConditionalPlan,
  AutoPlanDecisionTraceEntry,
  AutoPlanHpDistribution,
  AutoPlanInput,
  AutoPlanOpponentMoves,
  AutoPlanMatchupEstimate,
  AutoPlanOutcome,
  AutoPlanProgress,
  AutoPlanResult,
  AutoPlanSafety,
  AvailableItem,
  FullAutoPlanInput,
} from './autoPlan/autoPlan.types';

export {
  buildFullAutoPlan,
  buildFullAutoPlanParallel,
} from './autoPlan/autoPlanWholeBattle';

export function buildAutoPlan(input: AutoPlanInput): AutoPlanResult {
  const responseNote = opponentMoveSelectionNote(input);
  const requested = input.safety ?? 'any';
  const requestedTiers: AutoPlanSafety[] =
    requested === 'crit-safe'
      ? ['crit-safe']
      : requested === 'no-death'
        ? ['no-death', 'any']
        : ['any'];
  const unknownInfo =
    requested === 'crit-safe'
      ? unknownOpponentInfo(input.generation, input.defenderRoster)
      : [];
  if (unknownInfo.length) {
    const riskSources = unknownInfo.map(
      (detail) => `Zero-risk cannot be certified because ${detail}.`,
    );
    return {
      actions: [],
      attackerItem: input.attacker.item,
      outcome: 'no-ko',
      turns: 0,
      notes: [
        `No crit-safe plan can be certified because ${unknownInfo.join(' and ')}.`,
      ],
      itemChanges: {},
      decisionTrace: [],
      riskSources,
    };
  }
  const tiers = requestedTiers;
  let last: AutoPlanResult | undefined;
  const attemptedTrace: AutoPlanDecisionTraceEntry[] = [];
  for (const tier of tiers) {
    const plan = buildAutoPlanAtSafety({ ...input, safety: tier });
    last = plan;
    attemptedTrace.push(...(plan.decisionTrace ?? []));
    if (plan.outcome !== 'no-ko' || tier === tiers.at(-1)) {
      const riskSources = plan.riskSources?.length
        ? plan.riskSources
        : getRiskSourcesFromTrace(attemptedTrace);
      const allRiskSources = [
        ...unknownInfo.map(
          (detail) => `Zero-risk cannot be certified because ${detail}.`,
        ),
        ...riskSources,
      ];
      return {
        ...plan,
        decisionTrace: attemptedTrace,
        safetyTierAchieved: plan.outcome === 'no-ko' ? undefined : tier,
        riskSources: allRiskSources,
        notes: [
          ...plan.notes,
          ...(responseNote ? [responseNote] : []),
          ...(plan.outcome === 'no-ko'
            ? [
                `Search did not establish a complete ${safetyTierLabel(tier)} plan.`,
              ]
            : [`Safety tier achieved: ${safetyTierLabel(tier)}.`]),
          ...(unknownInfo.length
            ? [`Zero-risk was skipped because ${unknownInfo.join(' and ')}.`]
            : []),
          ...(tier === requested
            ? []
            : [
                `No plan was found at the requested ${requested} tier within the search limits; returned the best line at ${tier}.`,
                ...allRiskSources.map((source) => `Risk source: ${source}`),
              ]),
        ],
      };
    }
  }
  return last!;
}

function buildAutoPlanAtSafety(input: AutoPlanInput): AutoPlanResult {
  const decisionTrace: AutoPlanDecisionTraceEntry[] = [];
  const empty: AutoPlanResult = {
    actions: [],
    attackerItem: input.attacker.item,
    outcome: 'no-ko',
    turns: 0,
    notes: [
      'No damaging moves to plan with.',
      'Assumes all moves hit; move accuracy is not modeled.',
    ],
    itemChanges: {},
    decisionTrace,
    riskSources: [],
  };
  const best = planSegment(input, 'search', decisionTrace)[0];
  if (!best) {
    return input.safety === 'no-death' || input.safety === 'crit-safe'
      ? {
          ...empty,
          notes: [
            'No risk-free line was found within the search limits.',
            'Assumes all moves hit; move accuracy is not modeled.',
          ],
        }
      : empty;
  }

  const notes: string[] = [];
  if (best.line.actions.some((a) => a.type === 'move' && a.move.skipped)) {
    notes.push('Assumes at least one turn lost to sleep.');
  }
  notes.push(...accuracyNotes(best.line.actions));
  notes.push(faintProbabilityNote(best.faintProbability));
  return {
    actions: best.line.actions,
    attackerItem: best.item,
    outcome: best.outcome,
    turns: best.turns,
    notes,
    itemChanges:
      best.item === input.attacker.item
        ? {}
        : { [input.attackerRosterId]: best.item },
    decisionTrace,
    riskSources: getRiskSourcesFromResults(best.line.results),
    estimatedFaintProbability: best.faintProbability,
    conditionalPlan: best.conditionalPlan,
  };
}
