import type {
  AutoPlanDecisionTraceEntry,
  AutoPlanProgress,
  AutoPlanResult,
  AutoPlanSafety,
  FullAutoPlanInput,
} from './autoPlan.types';
import {
  MAX_FULL_PLAN_SEARCH_NODES,
  buildFullAutoPlanAtSafety,
} from './autoPlanBattleSearch';
import { compareCosts } from './autoPlanCandidates';
import {
  fullPlanLoadoutReplanLimit,
  optimizeFullBattleLoadout,
} from './autoPlanLoadout';
import { safetyTierLabel, unknownOpponentInfo } from './autoPlanMoves';
import { getRiskSourcesFromTrace } from './autoPlanNotes';
import {
  fullPlanLoadoutBudgetReached,
  fullPlanSearchCosts,
} from './autoPlanResultMetadata';

function comparePlanSearchResults(
  a: AutoPlanResult,
  b: AutoPlanResult,
): number {
  const incompleteOrder =
    Number(a.outcome === 'no-ko') - Number(b.outcome === 'no-ko');
  if (incompleteOrder !== 0) return incompleteOrder;
  const aCost = fullPlanSearchCosts.get(a);
  const bCost = fullPlanSearchCosts.get(b);
  if (aCost && bCost) {
    const costOrder = compareCosts(aCost, bCost);
    if (costOrder !== 0) return costOrder;
  }
  return a.turns - b.turns;
}

function wideningBeamWidths(requested: number): number[] {
  const widths = [1, 3, 10].filter((width) => width < requested);
  if (widths.at(-1) !== requested) widths.push(requested);
  return widths;
}

/**
 * Plans the whole battle with a bounded beam across matchup states. Switching in costs a turn, and
 * the AI's replacement is predicted after each KO.
 * Held items are prepared before the fight and optimized against the full opponent sequence.
 */
export function buildFullAutoPlan(
  input: FullAutoPlanInput,
  onProgress?: (progress: AutoPlanProgress) => void,
): AutoPlanResult {
  const requested = input.safety ?? 'any';
  const requestedTiers: AutoPlanSafety[] =
    requested === 'crit-safe'
      ? ['crit-safe', 'no-death', 'any']
      : requested === 'no-death'
        ? ['no-death', 'any']
        : ['any'];
  const unknownInfo =
    requested === 'crit-safe'
      ? unknownOpponentInfo(input.generation, input.defenderRoster)
      : [];
  const tiers = unknownInfo.length
    ? requestedTiers.filter((tier) => tier !== 'crit-safe')
    : requestedTiers;
  const requestedWidth = Number.isFinite(input.beamWidth)
    ? Math.max(1, Math.min(10, Math.floor(input.beamWidth!)))
    : 3;
  const beamWidths = wideningBeamWidths(requestedWidth);
  const checksPerTier = beamWidths.length + fullPlanLoadoutReplanLimit(input);
  const total = tiers.length * checksPerTier;
  let completed = 0;
  let skipped = 0;
  const report = (message: string) =>
    onProgress?.({ message, completed, skipped, total });
  report('Preparing search');
  const nodeBudgetPerWidth = Math.max(
    1,
    Math.floor(MAX_FULL_PLAN_SEARCH_NODES / beamWidths.length),
  );
  let last: AutoPlanResult | undefined;
  const attemptedTrace: AutoPlanDecisionTraceEntry[] = [];
  for (const [tierIndex, tier] of tiers.entries()) {
    let bestForTier: AutoPlanResult | undefined;
    for (const width of beamWidths) {
      const planInput = { ...input, safety: tier, beamWidth: width };
      const reportStage = (stage: string) =>
        report(`${safetyTierLabel(tier)}, search width ${width}: ${stage}`);
      const completedBeforeWidth = completed;
      const completeCheck = () => {
        completed += 1;
        reportStage('search check complete');
      };
      reportStage('preparing matchups');
      const plan =
        width === requestedWidth &&
        (input.continuationActions === undefined ||
          input.allowContinuationSetupChanges)
          ? optimizeFullBattleLoadout(
              planInput,
              nodeBudgetPerWidth,
              buildFullAutoPlanAtSafety,
              reportStage,
              completeCheck,
            )
          : buildFullAutoPlanAtSafety(
              planInput,
              nodeBudgetPerWidth,
              new Map(),
              new Map(),
              reportStage,
            );
      if (width === requestedWidth) {
        skipped +=
          1 +
          fullPlanLoadoutReplanLimit(input) -
          (completed - completedBeforeWidth);
      } else {
        completeCheck();
      }
      reportStage('search checks settled');
      last = plan;
      attemptedTrace.push(...(plan.decisionTrace ?? []));
      if (!bestForTier || comparePlanSearchResults(plan, bestForTier) < 0) {
        bestForTier = plan;
      }
    }
    const plan = bestForTier ?? last!;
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
      const result = {
        ...plan,
        decisionTrace: attemptedTrace,
        safetyTierAchieved: plan.outcome === 'no-ko' ? undefined : tier,
        riskSources: allRiskSources,
        notes: [
          ...plan.notes,
          ...(fullPlanLoadoutBudgetReached.has(plan)
            ? [
                `Whole-battle item search reached its ${fullPlanLoadoutBudgetReached.get(plan)}-replan budget; returning the best loadout found so far.`,
              ]
            : []),
          ...(beamWidths.length > 1
            ? [`Search widened through beam widths ${beamWidths.join(', ')}.`]
            : []),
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
      skipped += (tiers.length - tierIndex - 1) * checksPerTier;
      report('Search complete');
      return result;
    }
  }
  return last!;
}
