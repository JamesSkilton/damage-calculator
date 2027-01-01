import type {
  AutoPlanConditionalPlan,
  AutoPlanHpDistribution,
  AutoPlanMatchupEstimate,
  AutoPlanOutcome,
} from './autoPlan.types';
import type { AutoPlanLine } from './autoPlanHp';

export const MAX_TURNS = 6;

const OUTCOME_RANK: Record<AutoPlanOutcome, number> = {
  'guaranteed-ko': 0,
  'risky-ko': 1,
  'no-ko': 2,
};

export interface Candidate {
  attackerId: string;
  item: string | undefined;
  line: AutoPlanLine;
  outcome: AutoPlanOutcome;
  turns: number;
  faintProbability: number;
  hpDistribution: AutoPlanHpDistribution;
  /** A deliberate partial line that weakens the opponent so another party member can finish it. */
  chip?: boolean;
  conditionalPlan?: AutoPlanConditionalPlan;
  conditionalOutcomes?: readonly AutoPlanLine[];
}

export interface MatchupAnalysis extends AutoPlanMatchupEstimate {
  maxDamage: number;
  minDamage: number;
  opponentDamage: number;
  estimateMovesFirst: boolean;
  attackerMaxHp: number;
  defenderMaxHp: number;
  quickCounter?: {
    turns: number;
    requiredHp: number;
    defenderHp: number;
  };
}

export type CandidateCost = readonly [
  incomplete: number,
  faintProbability: number,
  answerSetLoss: number,
  resources: number,
  hpLost: number,
  turns: number,
  remainingOpponentHp: number,
];

export type BattleCost = readonly [
  fainted: number,
  faintProbability: number,
  uncoveredOpponents: number,
  primaryQualityLoss: number,
  missingBackups: number,
  backupQualityLoss: number,
  resources: number,
  turns: number,
];

export type ItemLoadoutChoices = ReadonlyMap<
  string,
  readonly (string | undefined)[]
>;

export function lastAttackerHp(line: AutoPlanLine): number {
  return line.results.at(-1)?.attackerHp.min ?? 0;
}

export function lastDefenderHp(line: AutoPlanLine): number {
  return line.results.at(-1)?.defenderHp.max ?? 0;
}

export function lowestAttackerHp(line: AutoPlanLine): number | undefined {
  const hp = line.results.map((step) => step.attackerHp.min);
  return hp.length > 0 ? Math.min(...hp) : undefined;
}

function consumedResources(candidate: Candidate): number {
  const itemState = candidate.line.results.at(-1)?.items[candidate.attackerId];
  return itemState && itemState !== 'held' ? 1 : 0;
}

export function candidateCost(
  candidate?: Candidate,
  preferRemainingHp = true,
): CandidateCost {
  if (!candidate) {
    return [1, 1, 0, 0, 0, MAX_TURNS, Number.MAX_SAFE_INTEGER];
  }
  return [
    candidate.outcome === 'no-ko' ? 1 : 0,
    candidate.faintProbability,
    0,
    consumedResources(candidate),
    preferRemainingHp ? -lastAttackerHp(candidate.line) : 0,
    candidate.turns,
    lastDefenderHp(candidate.line),
  ];
}

export function compareCosts(
  a: readonly number[],
  b: readonly number[],
): number {
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return 0;
}

export function addCosts(a: CandidateCost, b: CandidateCost): CandidateCost {
  return [
    a[0] + b[0],
    a[1] + b[1],
    a[2] + b[2],
    a[3] + b[3],
    a[4] + b[4],
    a[5] + b[5],
    a[6] + b[6],
  ];
}

export function isBetter(
  a: Candidate,
  b: Candidate | undefined,
  currentItem?: string,
  preferRemainingHp = true,
): boolean {
  if (!b) return true;
  const costOrder = compareCosts(
    candidateCost(a, preferRemainingHp),
    candidateCost(b, preferRemainingHp),
  );
  if (costOrder !== 0) return costOrder < 0;
  return a.item === currentItem && b.item !== currentItem;
}

function compareCandidates(
  a: Candidate,
  b: Candidate,
  currentItem?: string,
  preferRemainingHp = true,
): number {
  const costOrder = compareCosts(
    candidateCost(a, preferRemainingHp),
    candidateCost(b, preferRemainingHp),
  );
  if (costOrder !== 0) return costOrder;
  if (a.item === currentItem && b.item !== currentItem) return -1;
  if (b.item === currentItem && a.item !== currentItem) return 1;
  return 0;
}

function candidateStateKey(candidate: Candidate): string {
  const end = candidate.line.results.at(-1);
  return JSON.stringify({
    outcome: candidate.outcome,
    attackerHp: end?.attackerHp,
    defenderHp: end?.defenderHp,
    statuses: end?.statuses,
    items: end?.items,
    boosts: end?.boosts,
    types: end?.types,
    eatenBerries: end?.eatenBerries,
    field: end?.field,
    sleepServed: candidate.line.sleepServed,
    setupUsed: candidate.line.setupUsed,
    lockedMove: candidate.line.lockedMove,
    item: candidate.item,
    hpDistribution: [...candidate.hpDistribution].sort(([a], [b]) => a - b),
  });
}

export function topDistinctCandidates(
  candidates: readonly Candidate[],
  width: number,
  currentItem?: string,
  preferRemainingHp = true,
): Candidate[] {
  const unique = new Map<string, Candidate>();
  for (const candidate of candidates) {
    const key = candidateStateKey(candidate);
    const previous = unique.get(key);
    if (
      !previous ||
      isBetter(candidate, previous, currentItem, preferRemainingHp)
    ) {
      unique.set(key, candidate);
    }
  }
  return [...unique.values()]
    .sort((a, b) => compareCandidates(a, b, currentItem, preferRemainingHp))
    .slice(0, width);
}

export function matchupCost(candidate: Candidate | undefined): number {
  if (!candidate) return (OUTCOME_RANK['no-ko'] + 1) * 100 + MAX_TURNS * 20;
  return (
    OUTCOME_RANK[candidate.outcome] * 100 +
    candidate.turns * 10 +
    lastDefenderHp(candidate.line) / 1000 -
    lastAttackerHp(candidate.line) / 10000
  );
}
