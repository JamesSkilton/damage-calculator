import type {
  AutoPlanDecisionTraceEntry,
  AutoPlanProgress,
  AutoPlanResult,
  AutoPlanSafety,
  FullAutoPlanInput,
} from './autoPlan.types';
import { buildFullAutoPlanAtSafety } from './autoPlanBattleSearch';
import { resolveFullPlanSearchBudget } from './autoPlanSettings';
import { compareCosts } from './autoPlanCandidates';
import {
  fullPlanLoadoutReplanLimit,
  optimizeFullBattleLoadout,
  optimizeFullBattleLoadoutParallel,
  type OrderedFullBattleTrialRunner,
} from './autoPlanLoadout';
import { safetyTierLabel, unknownOpponentInfo } from './autoPlanMoves';
import {
  getRiskSourcesFromTrace,
  opponentMoveSelectionNote,
} from './autoPlanNotes';
import {
  fullPlanLoadoutBudgetReached,
  fullPlanSearchCosts,
} from './autoPlanResultMetadata';
import { appendDecisionTrace } from './autoPlanTrace';

function comparePlanSearchResults(
  a: AutoPlanResult,
  b: AutoPlanResult,
): number {
  const incompleteOrder =
    Number(a.outcome === 'no-ko') - Number(b.outcome === 'no-ko');
  if (incompleteOrder !== 0) return incompleteOrder;
  if (a.outcome === 'no-ko' && b.outcome === 'no-ko') {
    const remainingOrder =
      (a.remainingOpponentIds?.length ?? Number.MAX_SAFE_INTEGER) -
      (b.remainingOpponentIds?.length ?? Number.MAX_SAFE_INTEGER);
    if (remainingOrder !== 0) return remainingOrder;
  }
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
  onCandidate?: (plan: AutoPlanResult) => void,
  options?: { requestedSafetyOnly?: boolean },
): AutoPlanResult {
  const responseNote = opponentMoveSelectionNote(input);
  const searchNodeBudget = resolveFullPlanSearchBudget(input.searchNodeBudget);
  const requested = input.safety ?? 'any';
  const requestedTiers: AutoPlanSafety[] =
    requested === 'crit-safe'
      ? ['crit-safe']
      : requested === 'no-death'
        ? options?.requestedSafetyOnly
          ? ['no-death']
          : ['no-death', 'any']
        : ['any'];
  const unknownInfo =
    requested === 'crit-safe'
      ? unknownOpponentInfo(input.generation, input.defenderRoster)
      : [];
  const tiers = unknownInfo.length ? [] : requestedTiers;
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
  if (unknownInfo.length) {
    report('Search complete');
    return uncertifiedCritSafePlan(input, unknownInfo);
  }
  const minimumNodeBudget = Math.max(
    1,
    Math.floor(searchNodeBudget / beamWidths.length),
  );
  let last: AutoPlanResult | undefined;
  let bestIncomplete: AutoPlanResult | undefined;
  const attemptedTrace: AutoPlanDecisionTraceEntry[] = [];
  for (const [tierIndex, tier] of tiers.entries()) {
    let bestForTier: AutoPlanResult | undefined;
    let bestReported: AutoPlanResult | undefined;
    const reportCandidate = (plan: AutoPlanResult) => {
      if (
        !onCandidate ||
        plan.outcome === 'no-ko' ||
        (bestReported && comparePlanSearchResults(plan, bestReported) >= 0)
      )
        return;
      bestReported = plan;
      onCandidate(plan);
    };
    for (const width of beamWidths) {
      const planInput = { ...input, safety: tier, beamWidth: width };
      const nodeBudget = Math.max(
        minimumNodeBudget,
        width === requestedWidth
          ? searchNodeBudget
          : Math.floor((searchNodeBudget / requestedWidth) * width),
      );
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
              nodeBudget,
              buildFullAutoPlanAtSafety,
              reportStage,
              completeCheck,
              minimumNodeBudget,
              reportCandidate,
            )
          : buildFullAutoPlanAtSafety(
              planInput,
              nodeBudget,
              new Map(),
              new Map(),
              reportStage,
            );
      reportCandidate(plan);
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
      appendDecisionTrace(attemptedTrace, plan.decisionTrace);
      if (!bestForTier || comparePlanSearchResults(plan, bestForTier) < 0) {
        bestForTier = plan;
      }
    }
    let plan = bestForTier ?? last!;
    if (
      plan.outcome === 'no-ko' &&
      (!bestIncomplete || comparePlanSearchResults(plan, bestIncomplete) < 0)
    ) {
      bestIncomplete = plan;
    }
    if (plan.outcome === 'no-ko' && tier === tiers.at(-1)) {
      plan = bestIncomplete!;
    }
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
          ...(responseNote ? [responseNote] : []),
          ...(fullPlanLoadoutBudgetReached.has(plan)
            ? [
                `Whole-battle item search reached its ${fullPlanLoadoutBudgetReached.get(plan)}-replan budget; returning the best loadout found so far.`,
              ]
            : []),
          ...(beamWidths.length > 1
            ? [`Search widened through beam widths ${beamWidths.join(', ')}.`]
            : []),
          ...(plan.outcome === 'no-ko'
            ? ['No complete plan was found within the search limits.']
            : [`Safety tier achieved: ${safetyTierLabel(tier)}.`]),
          ...(unknownInfo.length
            ? [`Zero-risk was skipped because ${unknownInfo.join(' and ')}.`]
            : []),
          ...(tier === requested || plan.outcome === 'no-ko'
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

export async function buildFullAutoPlanParallel(
  input: FullAutoPlanInput,
  runTrials: OrderedFullBattleTrialRunner,
  onProgress?: (progress: AutoPlanProgress) => void,
  onCandidate?: (plan: AutoPlanResult) => void,
  onFallback?: (reason: string) => void,
): Promise<AutoPlanResult> {
  const responseNote = opponentMoveSelectionNote(input);
  const searchNodeBudget = resolveFullPlanSearchBudget(input.searchNodeBudget);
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
  const tiers = unknownInfo.length ? [] : requestedTiers;
  const requestedWidth = Number.isFinite(input.beamWidth)
    ? Math.max(1, Math.min(10, Math.floor(input.beamWidth!)))
    : 3;
  const beamWidths = wideningBeamWidths(requestedWidth);
  const checksPerTier = beamWidths.length + fullPlanLoadoutReplanLimit(input);
  const total = tiers.length * checksPerTier;
  let completed = 0;
  let skipped = 0;
  let fallbackReason: string | undefined;
  const report = (message: string) =>
    onProgress?.({ message, completed, skipped, total });
  report('Preparing search');
  if (unknownInfo.length) {
    report('Search complete');
    return uncertifiedCritSafePlan(input, unknownInfo);
  }
  const minimumNodeBudget = Math.max(
    1,
    Math.floor(searchNodeBudget / beamWidths.length),
  );
  let last: AutoPlanResult | undefined;
  let bestIncomplete: AutoPlanResult | undefined;
  const attemptedTrace: AutoPlanDecisionTraceEntry[] = [];
  for (const [tierIndex, tier] of tiers.entries()) {
    let bestForTier: AutoPlanResult | undefined;
    let bestReported: AutoPlanResult | undefined;
    const reportCandidate = (plan: AutoPlanResult) => {
      if (
        !onCandidate ||
        plan.outcome === 'no-ko' ||
        (bestReported && comparePlanSearchResults(plan, bestReported) >= 0)
      )
        return;
      bestReported = plan;
      onCandidate(plan);
    };
    for (const width of beamWidths) {
      const planInput = { ...input, safety: tier, beamWidth: width };
      const nodeBudget = Math.max(
        minimumNodeBudget,
        width === requestedWidth
          ? searchNodeBudget
          : Math.floor((searchNodeBudget / requestedWidth) * width),
      );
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
          ? await optimizeFullBattleLoadoutParallel(
              planInput,
              nodeBudget,
              buildFullAutoPlanAtSafety,
              runTrials,
              reportStage,
              completeCheck,
              minimumNodeBudget,
              reportCandidate,
              (reason) => {
                fallbackReason = reason;
                onFallback?.(reason);
              },
            )
          : buildFullAutoPlanAtSafety(
              planInput,
              nodeBudget,
              new Map(),
              new Map(),
              reportStage,
            );
      reportCandidate(plan);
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
      appendDecisionTrace(attemptedTrace, plan.decisionTrace);
      if (!bestForTier || comparePlanSearchResults(plan, bestForTier) < 0) {
        bestForTier = plan;
      }
    }
    let plan = bestForTier ?? last!;
    if (
      plan.outcome === 'no-ko' &&
      (!bestIncomplete || comparePlanSearchResults(plan, bestIncomplete) < 0)
    ) {
      bestIncomplete = plan;
    }
    if (plan.outcome === 'no-ko' && tier === tiers.at(-1)) {
      plan = bestIncomplete!;
    }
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
          ...(responseNote ? [responseNote] : []),
          ...(fullPlanLoadoutBudgetReached.has(plan)
            ? [
                `Whole-battle item search reached its ${fullPlanLoadoutBudgetReached.get(plan)}-replan budget; returning the best loadout found so far.`,
              ]
            : []),
          ...(beamWidths.length > 1
            ? [`Search widened through beam widths ${beamWidths.join(', ')}.`]
            : []),
          ...(plan.outcome === 'no-ko'
            ? ['No complete plan was found within the search limits.']
            : [`Safety tier achieved: ${safetyTierLabel(tier)}.`]),
          ...(unknownInfo.length
            ? [`Zero-risk was skipped because ${unknownInfo.join(' and ')}.`]
            : []),
          ...(tier === requested || plan.outcome === 'no-ko'
            ? []
            : [
                `No plan was found at the requested ${requested} tier within the search limits; returned the best line at ${tier}.`,
                ...allRiskSources.map((source) => `Risk source: ${source}`),
              ]),
          ...(fallbackReason
            ? [
                `Parallel item trials were not used; serial search selected: ${fallbackReason}`,
              ]
            : []),
        ],
      };
      skipped += (tiers.length - tierIndex - 1) * checksPerTier;
      report('Search complete');
      return result;
    }
  }
  return last!;
}

function uncertifiedCritSafePlan(
  input: FullAutoPlanInput,
  unknownInfo: readonly string[],
): AutoPlanResult {
  const riskSources = unknownInfo.map(
    (detail) => `Zero-risk cannot be certified because ${detail}.`,
  );
  return {
    actions: [],
    attackerItem: input.attackerRoster.find(
      (entry) => entry.id === input.attackerRosterId,
    )?.combatant.item,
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
