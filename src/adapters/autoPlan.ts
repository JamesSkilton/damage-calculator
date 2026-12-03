import type {
  BattleCombatant,
  BattleField,
  BattleGeneration,
} from 'domain/index';
import type {
  BattlePlanAction,
  BattlePlanMove,
  BattlePlanPartyState,
  BattlePlanRosterEntry,
  BattlePlanStepResult,
} from 'domain/battlePlan';
import type { BattleStatBoosts } from 'domain/shared';
import { calculateBattleSpeed } from 'calc-runtime';
import { Generations } from 'calc-runtime/core/data/index';
import { toID } from 'calc-runtime/core/util';
import { buildBattlePlanResults } from './battlePlan';
import { buildBattleCalcBreakdowns } from './battleCalc';
import { getMovePriority } from './movePriority';
import { getInflictedStatus, inflictsConfusion } from './moveStatus';
import { chooseAiSwitchIn, predictAiGraph } from './runAndBunAi';

const MAX_TURNS = 6;
const MAX_PARTY_SIZE = 6;
const MAX_FULL_PLAN_SEARCH_NODES = 1500;
const MAX_ZERO_RISK_POLICY_NODES = 500;
const MAX_LOADOUT_REPLANS = 12;
const LOADOUT_SHORTLIST_SIZE = 3;
const OUTCOME_RANK: Record<AutoPlanOutcome, number> = {
  'guaranteed-ko': 0,
  'risky-ko': 1,
  'no-ko': 2,
};
const DAMAGE_BREAKDOWN_CACHE_SIZE = 512;
const MAX_HP_DISTRIBUTION_STATES = 256;
const BEAM_WIDTH = 3;
const SETUP_BEAM_WIDTH = 2;
const CHOICE_ITEMS = new Set(['Choice Band', 'Choice Specs', 'Choice Scarf']);
const FLINCH_MOVES = new Set([
  'Air Slash',
  'Astonish',
  'Bite',
  'Bone Club',
  'Dark Pulse',
  'Double Iron Bash',
  'Dragon Rush',
  'Extrasensory',
  'Fake Out',
  'Fire Fang',
  'Headbutt',
  'Heart Stamp',
  'Hyper Fang',
  'Ice Fang',
  'Icicle Crash',
  'Iron Head',
  'Needle Arm',
  'Rock Slide',
  'Rolling Kick',
  'Sky Attack',
  'Snore',
  'Stomp',
  'Steamroller',
  'Thunder Fang',
  'Twister',
  'Waterfall',
  'Zen Headbutt',
  'Zing Zap',
]);
const TYPE_BOOST_ITEMS: Record<string, string> = {
  Normal: 'Silk Scarf',
  Fire: 'Charcoal',
  Water: 'Mystic Water',
  Electric: 'Magnet',
  Grass: 'Miracle Seed',
  Ice: 'Never-Melt Ice',
  Fighting: 'Black Belt',
  Poison: 'Poison Barb',
  Ground: 'Soft Sand',
  Flying: 'Sharp Beak',
  Psychic: 'Twisted Spoon',
  Bug: 'Silver Powder',
  Rock: 'Hard Stone',
  Ghost: 'Spell Tag',
  Dragon: 'Dragon Fang',
  Dark: 'Black Glasses',
  Steel: 'Metal Coat',
  Fairy: 'Fairy Feather',
};

const STATUS_CURE_BERRIES: Record<string, string> = {
  slp: 'Chesto Berry',
  par: 'Cheri Berry',
  psn: 'Pecha Berry',
  tox: 'Pecha Berry',
  brn: 'Rawst Berry',
  frz: 'Aspear Berry',
};

/** An item in the player's bag that the planner may hand to a party member. */
export interface AvailableItem {
  name: string;
  quantity: number;
}

/** Self-targeting stat moves the planner can't resolve itself; applied as a "Set state" correction. */
const SETUP_MOVES: Record<string, Partial<BattleStatBoosts>> = {
  'Swords Dance': { atk: 2 },
  'Dragon Dance': { atk: 1, spe: 1 },
  'Bulk Up': { atk: 1, def: 1 },
  'Hone Claws': { atk: 1 },
  'Nasty Plot': { spa: 2 },
  'Calm Mind': { spa: 1, spd: 1 },
  'Quiver Dance': { spa: 1, spd: 1, spe: 1 },
  'Work Up': { atk: 1, spa: 1 },
  Agility: { spe: 2 },
  'Rock Polish': { spe: 2 },
  'Iron Defense': { def: 2 },
  Amnesia: { spd: 2 },
  'Shell Smash': { atk: 2, spa: 2, spe: 2, def: -1, spd: -1 },
};

export interface AutoPlanInput {
  generation: BattleGeneration;
  attacker: BattleCombatant;
  defender: BattleCombatant;
  field: BattleField;
  attackerRoster: readonly BattlePlanRosterEntry[];
  defenderRoster: readonly BattlePlanRosterEntry[];
  attackerRosterId: string;
  defenderRosterId: string;
  attackerMoves: readonly BattlePlanMove[];
  defenderMoves: readonly BattlePlanMove[];
  /** Rank defender moves with the Run & Bun AI; otherwise rank by damage. */
  useRunAndBunAi: boolean;
  /** Risk the plan may take with fainting. Defaults to `any`. */
  safety?: AutoPlanSafety;
  /** Whether the attacker is on its first turn after switching in. Defaults to true. */
  attackerFirstTurnOut?: boolean;
  /** Whether the defender is on its first turn after switching in. Defaults to true. */
  defenderFirstTurnOut?: boolean;
  /** Party condition carried into a continued fight. */
  initialPartyState?: BattlePlanPartyState;
  /** HP distributions carried by the whole-battle search. */
  initialHpDistribution?: ReadonlyMap<string, AutoPlanHpDistribution>;
  /** Items the player owns. When given, only these (and the held item) are tried; otherwise a generic shortlist is. */
  availableItems?: readonly AvailableItem[];
}

export interface FullAutoPlanInput {
  generation: BattleGeneration;
  field: BattleField;
  attackerRoster: readonly BattlePlanRosterEntry[];
  defenderRoster: readonly BattlePlanRosterEntry[];
  attackerRosterId: string;
  defenderRosterId: string;
  useRunAndBunAi: boolean;
  initialPartyState?: BattlePlanPartyState;
  /** Keep the supplied lead when it remains alive. */
  lockStartingAttacker?: boolean;
  /** Risk the plan may take with fainting. Defaults to `any`. */
  safety?: AutoPlanSafety;
  /** Items available for pre-battle assignment; bag items are not used mid-fight. */
  availableItems?: readonly AvailableItem[];
  /** Next trainer's roster for pre-battle item lookahead in continued sequences. */
  futureDefenderRoster?: readonly BattlePlanRosterEntry[];
  /** Number of distinct whole-battle states to keep between opponent turns. Defaults to 3. */
  beamWidth?: number;
}

/**
 * How much risk to the attacker's Pokémon a plan may take:
 * - `any`: top predicted move; damage-roll faints are allowed.
 * - `no-death`: top three predicted moves; every damage roll must survive.
 * - `crit-safe`: every legal move, critical hits, and conservative speed ties.
 */
export type AutoPlanSafety = 'any' | 'no-death' | 'crit-safe';

export type AutoPlanOutcome = 'guaranteed-ko' | 'risky-ko' | 'no-ko';

export interface AutoPlanResult {
  actions: BattlePlanAction[];
  /** Item the attacker should hold for this line (undefined means no item). */
  attackerItem: string | undefined;
  outcome: AutoPlanOutcome;
  turns: number;
  notes: string[];
  /** Held items the plan changes per party member (roster id → item, undefined for none). */
  itemChanges: Record<string, string | undefined>;
  /** Party member the full plan leads with. */
  startingAttackerId?: string;
  /** Structured search trace for the considered choices and their outcomes. */
  decisionTrace?: AutoPlanDecisionTraceEntry[];
  /** Initial pairwise estimates used to derive safe answer sets. */
  matchupMatrix?: Readonly<
    Record<string, Readonly<Record<string, AutoPlanMatchupEstimate>>>
  >;
  /** Player roster IDs that can beat each opponent under the current safety tier. */
  answerSets?: Readonly<Record<string, readonly string[]>>;
  /** Opponent with the fewest safe answers, usually the ace. */
  bossOpponentId?: string;
  /** Strongest safety tier actually satisfied by the returned line. */
  safetyTierAchieved?: AutoPlanSafety;
  /** Specific opposing moves/rolls that can cause a faint in a risk-tier plan. */
  riskSources?: readonly string[];
  /** Estimated chance that at least one party member faints from rolls and critical hits. */
  estimatedFaintProbability?: number;
  /** Conditional response policy for plans that branch on predicted moves. */
  conditionalPlan?: AutoPlanConditionalPlan;
}

export interface AutoPlanConditionalPlan {
  turn: number;
  attackerMove: string;
  responses: readonly {
    opponentMove: string;
    actions: readonly BattlePlanAction[];
    next?: AutoPlanConditionalPlan;
  }[];
}

export interface AutoPlanMatchupEstimate {
  turnsToKo: number | null;
  safe: boolean;
  playerMovesFirst: boolean;
  bestMove?: string;
}

export type AutoPlanHpDistribution = ReadonlyMap<number, number>;

export interface AutoPlanDecisionTraceEntry {
  decision: string;
  option: string;
  cost: number;
  lowestSimulatedHp?: number;
  status: 'considered' | 'selected' | 'rejected';
  reason: string;
}

interface Line {
  actions: BattlePlanAction[];
  results: BattlePlanStepResult[];
  /** The attacker has already lost its action to the current sleep. */
  sleepServed: boolean;
  setupUsed: number;
  statusUsed: boolean;
  lockedMove?: string;
  defenderChoice?: string;
  confusionTurns?: number;
}

interface Candidate {
  attackerId: string;
  item: string | undefined;
  line: Line;
  outcome: AutoPlanOutcome;
  turns: number;
  faintProbability: number;
  hpDistribution: AutoPlanHpDistribution;
  conditionalPlan?: AutoPlanConditionalPlan;
  conditionalOutcomes?: readonly Line[];
}

interface MatchupAnalysis extends AutoPlanMatchupEstimate {
  maxDamage: number;
  opponentDamage: number;
  attackerMaxHp: number;
  defenderMaxHp: number;
}

type CandidateCost = readonly [
  incomplete: number,
  faintProbability: number,
  answerSetLoss: number,
  resources: number,
  hpLost: number,
  turns: number,
  remainingOpponentHp: number,
];
type BattleCost = readonly [
  fainted: number,
  faintProbability: number,
  answerSetLoss: number,
  resources: number,
  weightedHpLost: number,
  turns: number,
];
type ItemLoadoutChoices = ReadonlyMap<string, readonly (string | undefined)[]>;

const damageBreakdownCache = new Map<
  string,
  ReturnType<typeof buildBattleCalcBreakdowns>
>();
const fullPlanSearchCosts = new WeakMap<object, BattleCost>();
const fullPlanItemChoices = new WeakMap<object, ItemLoadoutChoices>();
const fullPlanLoadoutBudgetReached = new WeakMap<object, number>();

function cachedBattleCalcBreakdowns(
  input: Parameters<typeof buildBattleCalcBreakdowns>[0],
): ReturnType<typeof buildBattleCalcBreakdowns> {
  const key = JSON.stringify(input);
  const cached = damageBreakdownCache.get(key);
  if (cached) {
    damageBreakdownCache.delete(key);
    damageBreakdownCache.set(key, cached);
    return cached;
  }
  const result = buildBattleCalcBreakdowns(input);
  if (damageBreakdownCache.size >= DAMAGE_BREAKDOWN_CACHE_SIZE) {
    const oldest = damageBreakdownCache.keys().next().value;
    if (oldest !== undefined) damageBreakdownCache.delete(oldest);
  }
  damageBreakdownCache.set(key, result);
  return result;
}

let idCounter = 0;
const nextId = (prefix: string) => `${prefix}-auto-${++idCounter}`;

const plainMove = (name: string): BattlePlanMove => ({
  name,
  isCrit: false,
  hits: 1,
  isStellarFirstUse: false,
  timesUsed: 1,
});

function lastAttackerHp(line: Line): number {
  return line.results.at(-1)?.attackerHp.min ?? 0;
}

function lastDefenderHp(line: Line): number {
  return line.results.at(-1)?.defenderHp.max ?? 0;
}

function lowestAttackerHp(line: Line): number | undefined {
  const hp = line.results.map((step) => step.attackerHp.min);
  return hp.length > 0 ? Math.min(...hp) : undefined;
}

function consumedResources(candidate: Candidate): number {
  const itemState = candidate.line.results.at(-1)?.items[candidate.attackerId];
  return itemState && itemState !== 'held' ? 1 : 0;
}

function candidateCost(candidate?: Candidate): CandidateCost {
  if (!candidate) {
    return [1, 1, 0, 0, 0, MAX_TURNS, Number.MAX_SAFE_INTEGER];
  }
  return [
    candidate.outcome === 'no-ko' ? 1 : 0,
    candidate.faintProbability,
    0,
    consumedResources(candidate),
    -lastAttackerHp(candidate.line),
    candidate.turns,
    lastDefenderHp(candidate.line),
  ];
}

function compareCosts(a: readonly number[], b: readonly number[]): number {
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return 0;
}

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

function optimizeFullBattleLoadout(
  input: FullAutoPlanInput,
  searchNodeBudget: number,
): AutoPlanResult {
  if (input.initialPartyState) {
    return buildFullAutoPlanAtSafety(input, searchNodeBudget);
  }
  let best = buildFullAutoPlanAtSafety(input, searchNodeBudget);
  const choices = fullPlanItemChoices.get(best);
  if (!choices?.size) return best;
  const assignment = new Map(Object.entries(best.itemChanges));
  const visited = new Set<string>();
  const assignmentKey = (items: ReadonlyMap<string, string | undefined>) =>
    JSON.stringify(
      input.attackerRoster.map((entry) => [
        entry.id,
        items.has(entry.id) ? items.get(entry.id) : entry.combatant.item,
      ]),
    );
  const itemPreference = (plan: AutoPlanResult) =>
    input.attackerRoster.reduce((rank, entry) => {
      const item = Object.hasOwn(plan.itemChanges, entry.id)
        ? plan.itemChanges[entry.id]
        : entry.combatant.item;
      const itemRank = choices
        .get(entry.id)
        ?.findIndex((candidate) => candidate === item);
      return rank + (itemRank === undefined || itemRank < 0 ? 10 : itemRank);
    }, 0);
  const compareItemTrials = (a: AutoPlanResult, b: AutoPlanResult) => {
    const aCost = fullPlanSearchCosts.get(a);
    const bCost = fullPlanSearchCosts.get(b);
    if (aCost && bCost) {
      const objectiveOrder = compareCosts(
        aCost.slice(0, -1),
        bCost.slice(0, -1),
      );
      if (objectiveOrder !== 0) return objectiveOrder;
    }
    const incompleteOrder =
      Number(a.outcome === 'no-ko') - Number(b.outcome === 'no-ko');
    if (incompleteOrder !== 0) return incompleteOrder;
    const itemOrder = itemPreference(a) - itemPreference(b);
    return itemOrder || a.turns - b.turns;
  };
  const loadoutHasStock = (items: ReadonlyMap<string, string | undefined>) => {
    if (!input.availableItems) return true;
    const stock = new Map<string, number>();
    for (const item of input.availableItems) {
      const id = toID(item.name);
      stock.set(id, (stock.get(id) ?? 0) + item.quantity);
    }
    for (const entry of input.attackerRoster) {
      if (!entry.combatant.item) continue;
      const id = toID(entry.combatant.item);
      stock.set(id, (stock.get(id) ?? 0) + 1);
    }
    const selected = new Map<string, number>();
    for (const entry of input.attackerRoster) {
      const item = items.has(entry.id)
        ? items.get(entry.id)
        : entry.combatant.item;
      if (item) {
        const id = toID(item);
        selected.set(id, (selected.get(id) ?? 0) + 1);
      }
    }
    return [...selected].every(([id, count]) => count <= (stock.get(id) ?? 0));
  };
  const nextAssignment = (
    current: ReadonlyMap<string, string | undefined>,
    entry: BattlePlanRosterEntry,
    item: string | undefined,
  ) => {
    const next = new Map(current);
    if (
      toID(item ?? '') === toID(entry.combatant.item ?? '') &&
      Boolean(item) === Boolean(entry.combatant.item)
    ) {
      next.delete(entry.id);
    } else {
      next.set(entry.id, item);
    }
    return next;
  };
  const trace: AutoPlanDecisionTraceEntry[] = [];
  const maxReplans = Math.min(
    MAX_LOADOUT_REPLANS,
    Math.max(4, input.attackerRoster.length * 2),
  );
  let replans = 0;
  let budgetReached = false;
  let improved = true;
  visited.add(assignmentKey(assignment));

  while (improved && !budgetReached) {
    improved = false;
    const fought = new Set<string>([
      ...(best.startingAttackerId ? [best.startingAttackerId] : []),
      ...best.actions.flatMap((action) =>
        action.type === 'switch' && action.actor === 'attacker'
          ? [action.targetPokemonId]
          : [],
      ),
    ]);
    for (const entry of input.attackerRoster) {
      if (!fought.has(entry.id)) continue;
      let bestForEntry = best;
      let bestAssignment = assignment;
      let selectedTrace: AutoPlanDecisionTraceEntry | undefined;
      for (const item of choices.get(entry.id) ?? [
        entry.combatant.item,
        undefined,
      ]) {
        const trialAssignment = nextAssignment(assignment, entry, item);
        const key = assignmentKey(trialAssignment);
        if (key === assignmentKey(assignment) || visited.has(key)) continue;
        if (!loadoutHasStock(trialAssignment)) {
          recordDecision(
            trace,
            'whole-battle item allocation',
            `${entry.label}: ${item ?? 'no item'}`,
            1_000_000_000,
            undefined,
            'rejected',
            'The assignment exceeds shared held-item and bag stock.',
          );
          continue;
        }
        if (replans >= maxReplans) {
          budgetReached = true;
          break;
        }
        visited.add(key);
        replans += 1;
        const trial = buildFullAutoPlanAtSafety(
          input,
          searchNodeBudget,
          trialAssignment,
          choices,
        );
        const improves = compareItemTrials(trial, bestForEntry) < 0;
        const simulatedHp =
          trial.decisionTrace
            ?.map((decision) => decision.lowestSimulatedHp)
            .filter((hp): hp is number => hp !== undefined) ?? [];
        const traceEntry = recordDecision(
          trace,
          'whole-battle item allocation',
          `${entry.label}: ${item ?? 'no item'}`,
          (trial.estimatedFaintProbability ?? 0) * 1_000_000 + trial.turns,
          simulatedHp.length ? Math.min(...simulatedHp) : undefined,
          improves ? 'selected' : 'rejected',
          improves
            ? 'The whole-battle lexicographic cost improved.'
            : 'The whole-battle lexicographic cost did not improve.',
        );
        if (improves) {
          if (selectedTrace) {
            selectedTrace.status = 'rejected';
            selectedTrace.reason =
              'Superseded by a better whole-battle item assignment.';
          }
          bestForEntry = trial;
          bestAssignment = trialAssignment;
          selectedTrace = traceEntry;
        }
      }
      if (bestForEntry !== best) {
        best = bestForEntry;
        assignment.clear();
        for (const [id, item] of bestAssignment) assignment.set(id, item);
        improved = true;
      }
      if (budgetReached) break;
    }
  }

  const result: AutoPlanResult = {
    ...best,
    decisionTrace: [...(best.decisionTrace ?? []), ...trace],
  };
  const cost = fullPlanSearchCosts.get(best);
  if (cost) fullPlanSearchCosts.set(result, cost);
  fullPlanItemChoices.set(result, fullPlanItemChoices.get(best) ?? choices);
  if (budgetReached) fullPlanLoadoutBudgetReached.set(result, maxReplans);
  return result;
}

function addCosts(a: CandidateCost, b: CandidateCost): CandidateCost {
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

function recordDecision(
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

function accuracyNotes(actions: readonly BattlePlanAction[]): string[] {
  const notes = ['Assumes all moves hit; move accuracy is not modeled.'];
  let turn = 1;
  for (const action of actions) {
    if (action.type === 'move' && !action.move.skipped) {
      const accuracy = action.move.accuracy;
      if (typeof accuracy === 'number' && accuracy < 100) {
        const actor =
          action.actor === 'attacker' ? 'Your Pokémon' : 'The opponent';
        notes.push(
          `Turn ${turn}: ${actor}'s ${action.move.name} (${accuracy}% accuracy) is assumed to hit.`,
        );
      }
    } else if (action.type === 'end-turn' && !action.replacement) {
      turn++;
    }
  }
  return notes;
}

function isBetter(
  a: Candidate,
  b: Candidate | undefined,
  currentItem?: string,
): boolean {
  if (!b) return true;
  const costOrder = compareCosts(candidateCost(a), candidateCost(b));
  if (costOrder !== 0) return costOrder < 0;
  return a.item === currentItem && b.item !== currentItem;
}

function compareCandidates(
  a: Candidate,
  b: Candidate,
  currentItem?: string,
): number {
  const costOrder = compareCosts(candidateCost(a), candidateCost(b));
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
    eatenBerries: end?.eatenBerries,
    field: end?.field,
    sleepServed: candidate.line.sleepServed,
    setupUsed: candidate.line.setupUsed,
    lockedMove: candidate.line.lockedMove,
    item: candidate.item,
    hpDistribution: [...candidate.hpDistribution].sort(([a], [b]) => a - b),
  });
}

function hpDistributionFromRange(
  range: { min: number; max: number },
  maxHp: number,
): Map<number, number> {
  const min = Math.max(0, Math.min(maxHp, Math.floor(range.min)));
  const max = Math.max(min, Math.min(maxHp, Math.floor(range.max)));
  const distribution = new Map<number, number>();
  const probability = 1 / (max - min + 1);
  for (let hp = min; hp <= max; hp++) distribution.set(hp, probability);
  return pruneHpDistribution(distribution);
}

function pruneHpDistribution(
  distribution: ReadonlyMap<number, number>,
): Map<number, number> {
  const normalized = new Map<number, number>();
  const total = [...distribution.values()].reduce(
    (sum, probability) => sum + probability,
    0,
  );
  if (total <= 0) return new Map([[0, 1]]);
  for (const [hp, probability] of distribution) {
    normalized.set(hp, probability / total);
  }
  if (normalized.size <= MAX_HP_DISTRIBUTION_STATES) return normalized;

  const ranked = [...normalized].sort((a, b) => b[1] - a[1]);
  const kept = ranked.slice(0, MAX_HP_DISTRIBUTION_STATES - 1);
  const tail = ranked.slice(MAX_HP_DISTRIBUTION_STATES - 1);
  const lowestTailHp = Math.min(...tail.map(([hp]) => hp));
  const result = new Map(kept);
  result.set(
    lowestTailHp,
    (result.get(lowestTailHp) ?? 0) +
      tail.reduce((sum, [, probability]) => sum + probability, 0),
  );
  return result;
}

function damageRollProbabilities(
  details: ReturnType<typeof cachedBattleCalcBreakdowns>[number]['details'],
): [number, number][] {
  if (!details?.damageRollFrequency.length) return [[0, 1]];
  const total = details.damageRollFrequency.reduce(
    (sum, entry) => sum + entry.count,
    0,
  );
  return details.damageRollFrequency.map(({ damage, count }) => [
    damage,
    count / total,
  ]);
}

function applyDamageDistribution(
  current: ReadonlyMap<number, number>,
  damage: readonly [number, number][],
  maxHp: number,
): Map<number, number> {
  const next = new Map<number, number>();
  for (const [hp, hpProbability] of current) {
    for (const [amount, damageProbability] of damage) {
      const remaining = Math.max(0, Math.min(maxHp, hp - amount));
      next.set(
        remaining,
        (next.get(remaining) ?? 0) + hpProbability * damageProbability,
      );
    }
  }
  return pruneHpDistribution(next);
}

function applyDeterministicHpChange(
  current: ReadonlyMap<number, number>,
  hpChange: number,
  maxHp: number,
): Map<number, number> {
  const next = new Map<number, number>();
  for (const [hp, probability] of current) {
    const updated = Math.max(0, Math.min(maxHp, hp - hpChange));
    next.set(updated, (next.get(updated) ?? 0) + probability);
  }
  return pruneHpDistribution(next);
}

function criticalHitProbability(generation: BattleGeneration): number {
  return generation >= 6 ? 1 / 24 : 1 / 16;
}

function estimateLineFaintProbability(
  input: AutoPlanInput,
  line: Line,
  attackerId: string,
): { probability: number; hpDistribution: AutoPlanHpDistribution } {
  const attacker = input.attackerRoster.find(
    (entry) => entry.id === attackerId,
  );
  const defender = input.defenderRoster.find(
    (entry) => entry.id === input.defenderRosterId,
  );
  if (!attacker || !defender) {
    return { probability: 0, hpDistribution: new Map([[0, 1]]) };
  }
  const probeMove = input.attackerMoves[0] ?? plainMove('Tackle');
  const hpProbe = cachedBattleCalcBreakdowns({
    generation: input.generation,
    attacker: attacker.combatant,
    defender: defender.combatant,
    field: input.field,
    moves: [probeMove],
  })[0]?.details;
  const maxHp = hpProbe?.attackerMaxHp ?? 0;
  if (maxHp <= 0) return { probability: 0, hpDistribution: new Map([[0, 1]]) };

  const carried = input.initialPartyState?.[attackerId]?.hp;
  const supplied = input.initialHpDistribution?.get(attackerId);
  let distribution = supplied
    ? pruneHpDistribution(supplied)
    : carried
      ? hpDistributionFromRange(carried, maxHp)
      : hpDistributionFromRange(
          {
            min:
              attacker.combatant.currentHp > 0
                ? attacker.combatant.currentHp
                : maxHp,
            max:
              attacker.combatant.currentHp > 0
                ? attacker.combatant.currentHp
                : maxHp,
          },
          maxHp,
        );
  let representativeHp = [...distribution].reduce(
    (sum, [hp, probability]) => sum + hp * probability,
    0,
  );

  for (let index = 0; index < line.results.length; index++) {
    const step = line.results[index];
    const action = step.action;
    if (
      action.type === 'move' &&
      action.actor === 'defender' &&
      !action.move.skipped
    ) {
      const activeDefender =
        input.defenderRoster.find(
          (entry) => entry.id === step.activePokemonId,
        ) ?? defender;
      const defenderHp =
        step.defenderHp.max > 0
          ? step.defenderHp.max
          : activeDefender.combatant.currentHp;
      const liveDefender: BattleCombatant = {
        ...activeDefender.combatant,
        currentHp: Math.max(1, defenderHp),
        status: step.statuses[activeDefender.id],
        boosts:
          step.boosts[activeDefender.id] ?? activeDefender.combatant.boosts,
        item:
          step.items[activeDefender.id] === 'consumed'
            ? undefined
            : activeDefender.combatant.item,
      };
      const liveAttacker: BattleCombatant = {
        ...attacker.combatant,
        currentHp: Math.max(1, Math.round(representativeHp)),
        status: step.statuses[attackerId],
        boosts: step.boosts[attackerId] ?? attacker.combatant.boosts,
        item:
          step.items[attackerId] === 'consumed'
            ? undefined
            : attacker.combatant.item,
      };
      const move = { ...action.move, isCrit: false };
      const normalDetails = cachedBattleCalcBreakdowns({
        generation: input.generation,
        attacker: liveDefender,
        defender: liveAttacker,
        field: step.field,
        moves: [move],
      })[0]?.details;
      const criticalDetails = cachedBattleCalcBreakdowns({
        generation: input.generation,
        attacker: liveDefender,
        defender: liveAttacker,
        field: step.field,
        moves: [{ ...move, isCrit: true }],
      })[0]?.details;
      if (normalDetails && criticalDetails) {
        const chance = criticalHitProbability(input.generation);
        const rolls = [
          ...damageRollProbabilities(normalDetails).map(
            ([damage, probability]) =>
              [damage, probability * (1 - chance)] as [number, number],
          ),
          ...damageRollProbabilities(criticalDetails).map(
            ([damage, probability]) =>
              [damage, probability * chance] as [number, number],
          ),
        ];
        distribution = applyDamageDistribution(distribution, rolls, maxHp);
      }
      representativeHp = step.attackerHp.max;
      continue;
    }

    if (
      (action.type === 'move' && action.actor === 'attacker') ||
      action.type === 'end-turn'
    ) {
      const previousHp =
        index === 0 ? representativeHp : line.results[index - 1].attackerHp.max;
      const hpChange = previousHp - step.attackerHp.max;
      if (hpChange !== 0) {
        distribution = applyDeterministicHpChange(
          distribution,
          hpChange,
          maxHp,
        );
      }
    }
    representativeHp = step.attackerHp.max;
  }

  return {
    probability: distribution.get(0) ?? 0,
    hpDistribution: distribution,
  };
}

function faintProbabilityNote(probability: number): string {
  return `Estimated chance of a party faint from damage rolls and critical hits: ${(probability * 100).toFixed(1)}%.`;
}

function topDistinctCandidates(
  candidates: readonly Candidate[],
  width: number,
  currentItem?: string,
): Candidate[] {
  const unique = new Map<string, Candidate>();
  for (const candidate of candidates) {
    const key = candidateStateKey(candidate);
    const previous = unique.get(key);
    if (!previous || isBetter(candidate, previous, currentItem)) {
      unique.set(key, candidate);
    }
  }
  return [...unique.values()]
    .sort((a, b) => compareCandidates(a, b, currentItem))
    .slice(0, width);
}

function entryMoves(entry: BattlePlanRosterEntry): BattlePlanMove[] {
  const moves =
    entry.moves.length > 0 ? entry.moves : entry.combatant.moves.map(plainMove);
  return moves.filter((move) => move.name.trim());
}

function orderMovesForSearch(
  generation: BattleGeneration,
  attacker: BattleCombatant,
  defender: BattleCombatant,
  field: BattleField,
  moves: readonly BattlePlanMove[],
  opponentMoves: readonly BattlePlanMove[],
): BattlePlanMove[] {
  const breakdowns = cachedBattleCalcBreakdowns({
    generation,
    attacker,
    defender,
    field,
    moves,
  });
  let attackerSpeed = 0;
  let defenderSpeed = 0;
  try {
    attackerSpeed = calculateBattleSpeed({
      generation,
      combatant: attacker,
      field,
      side: 'attacker',
    });
    defenderSpeed = calculateBattleSpeed({
      generation,
      combatant: defender,
      field,
      side: 'defender',
    });
  } catch {
    // Missing speed inputs do not prevent damage-based move ordering.
  }
  const estimates = moves.map((move, index) => {
    const breakdown = breakdowns.find((entry) => entry.slotIndex === index);
    const damage = breakdown?.details?.possibleDamage.at(-1) ?? 0;
    const defenderHp =
      defender.currentHp > 0
        ? defender.currentHp
        : (breakdown?.details?.defenderMaxHp ?? Number.MAX_SAFE_INTEGER);
    const priority = getMovePriority(generation, move.name);
    const defenderPriority = Math.max(
      ...opponentMoves.map((candidate) =>
        getMovePriority(generation, candidate.name),
      ),
      0,
    );
    return {
      move,
      damage,
      knocksOut: damage >= defenderHp,
      movesFirst:
        priority > defenderPriority ||
        (priority === defenderPriority && attackerSpeed > defenderSpeed),
    };
  });
  return estimates
    .sort(
      (a, b) =>
        Number(b.knocksOut) - Number(a.knocksOut) ||
        Number(b.movesFirst) - Number(a.movesFirst) ||
        b.damage - a.damage,
    )
    .map(({ move }) => move);
}

/** Try every recognized owned item, or a generic shortlist when no bag is available. */
function getCandidateItems(
  input: {
    generation: BattleGeneration;
    attacker: BattleCombatant;
    defenderMoves: readonly { name: string }[];
  },
  attackerMoveNames: readonly string[],
  available?: readonly AvailableItem[],
): (string | undefined)[] {
  const { generation, attacker } = input;
  const data = Generations.get(generation);
  if (available) {
    const items: (string | undefined)[] = [attacker.item];
    const seen = new Set([toID(attacker.item ?? '')]);
    for (const item of available) {
      if (item.quantity <= 0) continue;
      const candidate = data.items.get(toID(item.name));
      if (!candidate || seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      items.push(candidate.name);
    }
    return items;
  }

  const moves = attackerMoveNames.map((name) => data.moves.get(toID(name)));
  const categories = new Set(moves.map((move) => move?.category));
  const names: string[] = [];
  if (categories.has('Physical')) names.push('Choice Band', 'Muscle Band');
  if (categories.has('Special')) names.push('Choice Specs', 'Wise Glasses');
  names.push('Choice Scarf', 'Life Orb', 'Expert Belt');
  for (const move of moves) {
    const boost = move?.type ? TYPE_BOOST_ITEMS[move.type] : undefined;
    if (boost) names.push(boost);
  }
  names.push('Leftovers', 'Oran Berry', 'Sitrus Berry');
  const inflicted = input.defenderMoves.map((move) =>
    getInflictedStatus(generation, move.name, attacker.types, undefined),
  );
  for (const status of new Set(inflicted)) {
    const berry = status && STATUS_CURE_BERRIES[status];
    if (berry) names.push(berry);
  }
  if (inflicted.some(Boolean)) names.push('Lum Berry');
  const seen = new Set<string | undefined>();
  const items: (string | undefined)[] = [];
  for (const name of [attacker.item, ...names]) {
    if (seen.has(name)) continue;
    seen.add(name);
    if (name && !data.items.get(toID(name))) continue;
    items.push(name);
  }
  return items;
}

interface DefenderChoiceInput {
  generation: BattleGeneration;
  ai: BattleCombatant;
  player: BattleCombatant;
  field: BattleField;
  aiMoves: readonly BattlePlanMove[];
  playerMoves: readonly BattlePlanMove[];
  firstTurnOut: boolean;
  berry: 'yes' | 'no' | 'maybe';
  useRunAndBunAi: boolean;
}

interface RankedDefenderMove {
  move: BattlePlanMove;
  score: number;
}

function rankDefenderMoves(input: DefenderChoiceInput): RankedDefenderMove[] {
  const moves = input.aiMoves.filter(
    (move) => move.name !== 'Fake Out' || input.firstTurnOut,
  );
  if (moves.length === 0) return [];
  if (input.useRunAndBunAi) {
    const prediction = predictAiGraph({
      generation: input.generation,
      ai: input.ai,
      player: input.player,
      field: input.field,
      aiHp: input.ai.currentHp,
      playerHp: input.player.currentHp,
      aiMoves: moves.map((move) => move.name),
      playerMoves: input.playerMoves.map((move) => move.name),
      firstTurnOut: input.firstTurnOut,
      aiBerryEaten: input.berry,
    });
    const ranked = prediction.moves.flatMap((predictionMove) => {
      const move = moves.find(
        (candidate) => candidate.name === predictionMove.name,
      );
      return move ? [{ move, score: predictionMove.chance }] : [];
    });
    if (ranked.length) {
      return ranked;
    }
  }
  const breakdowns = cachedBattleCalcBreakdowns({
    generation: input.generation,
    attacker: input.ai,
    defender: input.player,
    field: input.field,
    moves,
  });
  return breakdowns
    .map((breakdown) => ({
      move: moves[breakdown.slotIndex],
      damage: breakdown.details?.possibleDamage.at(-1) ?? 0,
    }))
    .filter((entry) => entry.move !== undefined)
    .sort((a, b) => b.damage - a.damage)
    .map(({ move, damage }) => ({ move: move!, score: damage }));
}

function selectDefenderMoves(
  ranked: readonly RankedDefenderMove[],
  safety: AutoPlanSafety | undefined,
): BattlePlanMove[] {
  if (safety === 'crit-safe') return ranked.map(({ move }) => move);
  const limit = safety === 'no-death' ? 3 : 1;
  const selected = ranked.slice(0, limit);
  const cutoffScore = selected.at(-1)?.score;
  if (cutoffScore === undefined) return [];
  return ranked
    .filter((entry, index) => index < limit || entry.score === cutoffScore)
    .map(({ move }) => move);
}

function worstCaseMove(
  generation: BattleGeneration,
  move: BattlePlanMove,
  safety: AutoPlanSafety | undefined,
): BattlePlanMove {
  if (safety === 'any') return move;
  const multihit = Generations.get(generation).moves.get(
    toID(move.name),
  )?.multihit;
  const maximumHits =
    typeof multihit === 'number'
      ? multihit
      : multihit
        ? Math.max(...multihit)
        : 1;
  return { ...move, hits: Math.max(move.hits, maximumHits) };
}

function safetyTierLabel(tier: AutoPlanSafety): string {
  return tier === 'crit-safe'
    ? 'Zero risk'
    : tier === 'no-death'
      ? 'Less risk'
      : 'Risk';
}

function unknownOpponentInfo(
  generation: BattleGeneration,
  roster: readonly BattlePlanRosterEntry[],
): string[] {
  return roster.flatMap((entry) => [
    ...(generation >= 3 && !entry.combatant.ability
      ? [`${entry.label}'s ability is unspecified`]
      : []),
  ]);
}

function searchWithItem(
  input: AutoPlanInput,
  item: string | undefined,
  damagingMoves: readonly BattlePlanMove[],
  setupMoves: readonly BattlePlanMove[],
  statusMoves: readonly BattlePlanMove[],
  trace?: AutoPlanDecisionTraceEntry[],
  topK = 1,
): Candidate[] {
  const { generation, field } = input;
  const attackerRoster = input.attackerRoster.map((entry) =>
    entry.id === input.attackerRosterId
      ? { ...entry, combatant: { ...entry.combatant, item } }
      : entry,
  );
  const attacker = { ...input.attacker, item };
  const attackerEntry = attackerRoster.find(
    (entry) => entry.id === input.attackerRosterId,
  );
  const defenderEntry = input.defenderRoster.find(
    (entry) => entry.id === input.defenderRosterId,
  );
  if (!attackerEntry || !defenderEntry) return [];
  const orderedDamagingMoves = orderMovesForSearch(
    generation,
    attacker,
    input.defender,
    field,
    damagingMoves,
    input.defenderMoves,
  );

  const simulate = (actions: BattlePlanAction[]) =>
    buildBattlePlanResults({
      generation,
      attacker,
      defender: input.defender,
      field,
      actions,
      attackerRoster,
      defenderRoster: input.defenderRoster,
      attackerRosterId: input.attackerRosterId,
      defenderRosterId: input.defenderRosterId,
      initialPartyState: input.initialPartyState,
    });

  const live = (
    entry: BattlePlanRosterEntry,
    side: 'attacker' | 'defender',
    line: Line,
  ): BattleCombatant => {
    const last = line.results.at(-1);
    const hp = last
      ? side === 'attacker'
        ? last.attackerHp.max
        : last.defenderHp.max
      : input.initialPartyState?.[entry.id]?.hp.min;
    return {
      ...entry.combatant,
      currentHp: hp === undefined ? entry.combatant.currentHp : Math.max(1, hp),
      status:
        last && entry.id in last.statuses
          ? last.statuses[entry.id]
          : (input.initialPartyState?.[entry.id]?.status ??
            entry.combatant.status),
      boosts: last?.boosts[entry.id] ?? entry.combatant.boosts,
      item:
        last?.items[entry.id] === 'consumed' ? undefined : entry.combatant.item,
    };
  };
  const speedOf = (
    combatant: BattleCombatant,
    side: 'attacker' | 'defender',
  ) => {
    try {
      return calculateBattleSpeed({ generation, combatant, field, side });
    } catch {
      return 0;
    }
  };

  const strict = input.safety === 'no-death' || input.safety === 'crit-safe';

  const chooseDefenderMoves = (line: Line): BattlePlanMove[] => {
    const last = line.results.at(-1);
    const ranked = rankDefenderMoves({
      generation,
      ai: live(defenderEntry, 'defender', line),
      player: live(attackerEntry, 'attacker', line),
      field: last?.field ?? field,
      aiMoves: input.defenderMoves.filter((move) => move.name),
      playerMoves: input.attackerMoves,
      firstTurnOut:
        (input.defenderFirstTurnOut ?? true) && line.actions.length === 0,
      berry: last?.eatenBerries[defenderEntry.id] ?? 'no',
      useRunAndBunAi: input.useRunAndBunAi,
    });
    return selectDefenderMoves(ranked, input.safety);
  };

  /** Plays one turn: both sides act in speed/priority order, then the turn closes unless the fight ended. */
  const playTurnAgainstMove = (
    line: Line,
    attackerMove: BattlePlanMove,
    defenderName: string | undefined,
    setup?: Partial<BattleStatBoosts>,
    speedTieOrder?: 'attacker' | 'defender',
  ): { line: Line } | { reason: string } => {
    const selectedDefenderMove = input.defenderMoves.find(
      (move) => move.name === defenderName,
    );
    const defenderMove = selectedDefenderMove
      ? worstCaseMove(generation, selectedDefenderMove, input.safety)
      : undefined;
    const attackerPriority = getMovePriority(generation, attackerMove.name);
    const defenderPriority = defenderName
      ? getMovePriority(generation, defenderName)
      : 0;
    const attackerSpeed = speedOf(
      live(attackerEntry, 'attacker', line),
      'attacker',
    );
    const defenderSpeed = speedOf(
      live(defenderEntry, 'defender', line),
      'defender',
    );
    const attackerFirst =
      attackerPriority !== defenderPriority
        ? attackerPriority > defenderPriority
        : attackerSpeed !== defenderSpeed
          ? attackerSpeed > defenderSpeed
          : (speedTieOrder ??
              (input.safety === 'any' ? 'attacker' : 'defender')) ===
            'attacker';

    let current: Line = { ...line, defenderChoice: undefined };
    const order: ('attacker' | 'defender')[] = attackerFirst
      ? ['attacker', 'defender']
      : ['defender', 'attacker'];
    for (const actor of order) {
      const last = current.results.at(-1);
      // The side that was knocked out earlier this turn still gets its slot; the calc skips it.
      const down =
        !!last && (last.attackerHp.max === 0 || last.defenderHp.max === 0);
      let move = actor === 'attacker' ? attackerMove : defenderMove;
      if (!move) continue;
      if (actor === 'defender' && input.safety === 'crit-safe') {
        move = { ...move, isCrit: true };
      }
      let sleepServed = current.sleepServed;
      let skipped = false;
      const opponentAlreadyMoved = current.actions.at(-1)?.actor === 'defender';
      if (actor === 'attacker' && !down) {
        const status = last?.statuses[attackerEntry.id];
        const losesToStatus =
          input.safety === 'crit-safe' &&
          (status === 'par' ||
            status === 'frz' ||
            (current.confusionTurns ?? 0) > 0 ||
            (opponentAlreadyMoved &&
              !!defenderName &&
              inflictsConfusion(
                defenderName,
                attackerEntry.combatant.ability,
              )));
        const losesToFlinch =
          input.safety === 'crit-safe' &&
          opponentAlreadyMoved &&
          !!defenderName &&
          (FLINCH_MOVES.has(defenderName) ||
            (input.generation >= 4 &&
              live(defenderEntry, 'defender', current).ability === 'Stench') ||
            (input.generation >= 2 &&
              ["King's Rock", 'Razor Fang'].includes(
                live(defenderEntry, 'defender', current).item ?? '',
              ))) &&
          (last?.damage.max ?? 0) > 0 &&
          !['Inner Focus', 'Shield Dust'].includes(
            attackerEntry.combatant.ability ?? '',
          );
        if (
          (status === 'slp' &&
            (!sleepServed || input.safety === 'crit-safe')) ||
          losesToStatus ||
          losesToFlinch
        ) {
          move = { ...move, skipped: true };
          skipped = true;
          if (status === 'slp') sleepServed = true;
        } else if (status !== 'slp') {
          sleepServed = false;
        }
      }
      const actions: BattlePlanAction[] = [
        ...current.actions,
        { id: nextId(actor), actor, type: 'move', move: { ...move } },
      ];
      let results = simulate(actions);
      if (actor === 'defender' && !down) {
        const setup = SETUP_MOVES[move.name];
        if (setup) {
          const base =
            results.at(-1)?.boosts[defenderEntry.id] ??
            defenderEntry.combatant.boosts;
          const boosts = { ...base };
          for (const [stat, stages] of Object.entries(setup)) {
            const key = stat as keyof BattleStatBoosts;
            boosts[key] = Math.max(
              -6,
              Math.min(6, (boosts[key] ?? 0) + stages),
            );
          }
          actions.push({
            id: nextId('state'),
            actor: 'defender',
            type: 'state',
            source: 'turn',
            boosts,
          });
          results = simulate(actions);
        }
      }
      if (actor === 'attacker' && setup && !skipped && !down) {
        const base =
          results.at(-1)?.boosts[attackerEntry.id] ??
          attackerEntry.combatant.boosts;
        const boosts = { ...base };
        for (const [stat, stages] of Object.entries(setup)) {
          const key = stat as keyof BattleStatBoosts;
          boosts[key] = Math.max(-6, Math.min(6, (boosts[key] ?? 0) + stages));
        }
        actions.push({
          id: nextId('state'),
          actor: 'attacker',
          type: 'state',
          source: 'turn',
          boosts,
        });
        results = simulate(actions);
      }
      current = {
        ...current,
        actions,
        results,
        sleepServed,
        confusionTurns:
          actor === 'defender' &&
          input.safety === 'crit-safe' &&
          defenderName &&
          inflictsConfusion(defenderName, attackerEntry.combatant.ability)
            ? 5
            : actor === 'attacker' &&
                skipped &&
                (current.confusionTurns ?? 0) > 0
              ? (current.confusionTurns ?? 0) - 1
              : current.confusionTurns,
        setupUsed: current.setupUsed + (actor === 'attacker' && setup ? 1 : 0),
      };
    }

    const end = current.results.at(-1);
    if (!end || current.results.some((step) => step.error)) {
      return { reason: 'The simulated turn contains an unresolved action.' };
    }
    if (end.attackerHp.max === 0) {
      return { reason: 'The attacker faints during this turn.' };
    }
    // Every turn closes, even one that ends in a KO; the replacement then gets its own turn.
    const actions: BattlePlanAction[] = [
      ...current.actions,
      { id: nextId('end-turn'), actor: 'attacker', type: 'end-turn' },
    ];
    current = { ...current, actions, results: simulate(actions) };
    if (current.results.at(-1)!.attackerHp.max === 0) {
      return { reason: 'The attacker faints at the end of this turn.' };
    }
    if (strict && current.results.some((step) => step.attackerHp.min === 0)) {
      return {
        reason:
          'Rejected by the strict safety setting because some roll faints the attacker.',
      };
    }
    return { line: current };
  };
  const playTurn = (
    line: Line,
    attackerMove: BattlePlanMove,
    setup?: Partial<BattleStatBoosts>,
  ): { line: Line } | { reason: string } => {
    const defenderMoves = chooseDefenderMoves(line);
    const responses = defenderMoves.length ? defenderMoves : [undefined];
    const branches = responses.flatMap((defenderMove) => {
      const defenderPriority = defenderMove
        ? getMovePriority(generation, defenderMove.name)
        : 0;
      const attackerPriority = getMovePriority(generation, attackerMove.name);
      const tied =
        defenderPriority === attackerPriority &&
        speedOf(live(attackerEntry, 'attacker', line), 'attacker') ===
          speedOf(live(defenderEntry, 'defender', line), 'defender');
      const orders: ('attacker' | 'defender' | undefined)[] =
        tied && input.safety === 'any' ? ['attacker', 'defender'] : [undefined];
      return orders.map((order) => {
        const branch = playTurnAgainstMove(
          line,
          attackerMove,
          defenderMove?.name,
          setup,
          order,
        );
        const branchLine = 'line' in branch ? branch.line : undefined;
        recordDecision(
          trace,
          `opponent response (${input.safety ?? 'any'}) on turn ${line.actions.filter((a) => a.type === 'end-turn').length + 1}`,
          `${defenderMove?.name ?? 'no move'}${order ? ` (${order} first on speed tie)` : ''}`,
          branchLine ? (lowestAttackerHp(branchLine) ?? 0) : 1_000_000,
          branchLine ? lowestAttackerHp(branchLine) : lowestAttackerHp(line),
          branchLine ? 'considered' : 'rejected',
          branchLine
            ? 'Response simulated for this safety tier.'
            : 'reason' in branch
              ? branch.reason
              : 'Unable to simulate this response.',
        );
        return branch;
      });
    });
    const failed = branches.find(
      (branch): branch is { reason: string } => !('line' in branch),
    );
    if (failed) {
      return { reason: failed.reason };
    }
    const surviving = branches.filter(
      (branch): branch is { line: Line } => 'line' in branch,
    );
    if (surviving.length === 0) {
      return {
        reason: 'Every considered opponent response faints the attacker.',
      };
    }
    return {
      line: surviving
        .map(({ line: branch }) => branch)
        .sort(
          (a, b) =>
            lowestAttackerHp(a)! - lowestAttackerHp(b)! ||
            lastDefenderHp(b) - lastDefenderHp(a),
        )[0]!,
    };
  };

  const locked = item !== undefined && CHOICE_ITEMS.has(item);
  const usableSetup = locked ? [] : setupMoves;
  const lineDecision = `move line (${input.attackerRosterId} vs ${input.defenderRosterId}; ${item ?? 'no item'})`;
  if (input.safety === 'crit-safe' || input.safety === 'no-death') {
    let policyNodes = 0;
    const solvePolicy = (
      line: Line,
      turn: number,
    ):
      | {
          line: Line;
          policy: AutoPlanConditionalPlan;
          turns: number;
          terminalLines: readonly Line[];
        }
      | undefined => {
      if (turn > MAX_TURNS || policyNodes++ >= MAX_ZERO_RISK_POLICY_NODES) {
        return undefined;
      }
      const options: {
        move: BattlePlanMove;
        setup?: Partial<BattleStatBoosts>;
        status?: boolean;
      }[] = orderedDamagingMoves
        .filter(
          (move) =>
            (!line.lockedMove || move.name === line.lockedMove) &&
            (move.name !== 'Fake Out' ||
              ((input.attackerFirstTurnOut ?? true) &&
                line.actions.length === 0)),
        )
        .map((move) => ({ move }));
      if (line.setupUsed === 0 && turn < MAX_TURNS) {
        for (const move of usableSetup) {
          options.push({ move, setup: SETUP_MOVES[move.name] });
        }
      }
      if (!locked && !line.statusUsed) {
        for (const move of statusMoves) options.push({ move, status: true });
      }
      for (const { move, setup, status } of options) {
        const responses = chooseDefenderMoves(line);
        const considered = responses.length ? responses : [undefined];
        const branches: {
          opponentMove: string;
          actions: readonly BattlePlanAction[];
          next?: AutoPlanConditionalPlan;
          line: Line;
          turns: number;
          terminalLines: readonly Line[];
        }[] = [];
        let failed = false;
        for (const response of considered) {
          const result = playTurnAgainstMove(line, move, response?.name, setup);
          if (!('line' in result)) {
            failed = true;
            recordDecision(
              trace,
              `opponent response (${input.safety}) on turn ${turn}`,
              `${move.name} if opponent uses ${response?.name ?? 'no move'}`,
              1_000_000 + turn,
              lowestAttackerHp(line),
              'rejected',
              result.reason,
            );
            break;
          }
          const child = result.line;
          child.statusUsed ||= status ?? false;
          const responseTrace = recordDecision(
            trace,
            `opponent response (${input.safety}) on turn ${turn}`,
            `${move.name} if opponent uses ${response?.name ?? 'no move'}`,
            lowestAttackerHp(child) ?? 0,
            lowestAttackerHp(child),
            'considered',
            'The branch survives this opponent response.',
          );
          child.lockedMove = locked && !setup ? move.name : undefined;
          const won = child.results.at(-1)?.defenderHp.max === 0;
          const continuation = won ? undefined : solvePolicy(child, turn + 1);
          if (!won && !continuation) {
            failed = true;
            if (responseTrace) {
              responseTrace.status = 'rejected';
              responseTrace.reason =
                'No continuation safely defeats the opponent within the turn limit.';
            }
            recordDecision(
              trace,
              `zero-risk policy turn ${turn}`,
              `${move.name} if opponent uses ${response?.name ?? 'no move'}`,
              1_000_000 + turn,
              lowestAttackerHp(child),
              'rejected',
              'No continuation safely defeats the opponent within the turn limit.',
            );
            break;
          }
          branches.push({
            opponentMove: response?.name ?? 'no move',
            actions: child.actions.slice(line.actions.length),
            next: continuation?.policy,
            line: continuation?.line ?? child,
            turns: continuation?.turns ?? turn,
            terminalLines: continuation?.terminalLines ?? [child],
          });
        }
        if (failed || branches.length !== considered.length) continue;
        const terminalLines = branches.flatMap(
          (branch) => branch.terminalLines,
        );
        const representative = [...terminalLines].sort(
          (a, b) =>
            (lowestAttackerHp(a) ?? 0) - (lowestAttackerHp(b) ?? 0) ||
            lastDefenderHp(b) - lastDefenderHp(a),
        )[0]!;
        recordDecision(
          trace,
          `zero-risk policy turn ${turn}`,
          move.name,
          Math.max(...branches.map((branch) => branch.turns)),
          lowestAttackerHp(representative),
          'selected',
          `Survives every considered response and guarantees a knockout in at most ${Math.max(...branches.map((branch) => branch.turns))} turns.`,
        );
        return {
          line: representative,
          policy: {
            turn,
            attackerMove: move.name,
            responses: branches.map(({ opponentMove, actions, next }) => ({
              opponentMove,
              actions,
              next,
            })),
          },
          turns: Math.max(...branches.map((branch) => branch.turns)),
          terminalLines,
        };
      }
      return undefined;
    };
    const policy = solvePolicy(
      {
        actions: [],
        results: [],
        sleepServed: false,
        setupUsed: 0,
        statusUsed: false,
      },
      1,
    );
    if (!policy) return [];
    const hpRisk = estimateLineFaintProbability(
      input,
      policy.line,
      input.attackerRosterId,
    );
    return [
      {
        attackerId: input.attackerRosterId,
        item,
        line: policy.line,
        outcome: 'guaranteed-ko',
        turns: policy.turns,
        faintProbability: hpRisk.probability,
        hpDistribution: hpRisk.hpDistribution,
        conditionalPlan: policy.policy,
        conditionalOutcomes: policy.terminalLines,
      },
    ];
  }

  let beam: Line[] = [
    {
      actions: [],
      results: [],
      sleepServed: false,
      setupUsed: 0,
      statusUsed: false,
      confusionTurns: 0,
    },
  ];
  let best: Candidate | undefined;
  let fallback: Line | undefined;
  let bestTrace: AutoPlanDecisionTraceEntry | undefined;
  let fallbackTrace: AutoPlanDecisionTraceEntry | undefined;
  const branchTraces = new Map<Line, AutoPlanDecisionTraceEntry>();
  const found: Candidate[] = [];
  const candidateTraces = new Map<Candidate, AutoPlanDecisionTraceEntry>();

  for (let turn = 1; turn <= MAX_TURNS; turn++) {
    const next: Line[] = [];
    for (const line of beam) {
      const options: {
        move: BattlePlanMove;
        setup?: Partial<BattleStatBoosts>;
        status?: boolean;
      }[] = orderedDamagingMoves
        .filter(
          (move) =>
            (!line.lockedMove || move.name === line.lockedMove) &&
            (move.name !== 'Fake Out' ||
              ((input.attackerFirstTurnOut ?? true) &&
                line.actions.length === 0)),
        )
        .map((move) => ({ move }));
      if (line.setupUsed === 0 && turn < MAX_TURNS) {
        for (const move of usableSetup) {
          options.push({ move, setup: SETUP_MOVES[move.name] });
        }
      }
      if (!locked && !line.statusUsed) {
        for (const move of statusMoves) options.push({ move, status: true });
      }
      for (const { move, setup, status } of options) {
        const result = playTurn(line, move, setup);
        if (!('line' in result)) {
          recordDecision(
            trace,
            lineDecision,
            `${move.name}${setup ? ' (setup)' : ''}`,
            1_000_000 + turn,
            lowestAttackerHp(line),
            'rejected',
            result.reason,
          );
          continue;
        }
        const child = result.line;
        child.statusUsed ||= status ?? false;
        const branch = recordDecision(
          trace,
          lineDecision,
          `${move.name}${setup ? ' (setup)' : ''}`,
          turn * 10 +
            lastDefenderHp(child) / 1000 -
            (lowestAttackerHp(child) ?? 0) / 10000,
          lowestAttackerHp(child),
          'considered',
          'Simulated successfully; retained for candidate ranking.',
        );
        child.lockedMove = locked && !setup ? move.name : undefined;
        const defenderDown = child.results.at(-1)!.defenderHp.max === 0;
        if (defenderDown) {
          const safe = child.results.every((step) => step.attackerHp.min > 0);
          const hpRisk = estimateLineFaintProbability(
            input,
            child,
            input.attackerRosterId,
          );
          const candidate: Candidate = {
            attackerId: input.attackerRosterId,
            item,
            line: child,
            outcome: safe ? 'guaranteed-ko' : 'risky-ko',
            turns: turn,
            faintProbability: hpRisk.probability,
            hpDistribution: hpRisk.hpDistribution,
          };
          found.push(candidate);
          if (branch) candidateTraces.set(candidate, branch);
          const retained = topDistinctCandidates(
            found,
            topK,
            input.attacker.item,
          );
          found.splice(0, found.length, ...retained);
          if (isBetter(candidate, best, input.attacker.item)) {
            if (bestTrace) {
              bestTrace.status = 'rejected';
              bestTrace.reason = 'Superseded by a better line in this matchup.';
            }
            best = candidate;
            bestTrace = branch;
            if (branch) {
              branch.status = 'selected';
              branch.reason = `Best line so far: ${candidate.outcome} in ${turn} turn${turn === 1 ? '' : 's'}.`;
            }
          } else if (branch) {
            branch.status = 'rejected';
            branch.reason = 'A better line already exists in this matchup.';
          }
        } else {
          next.push(child);
          if (branch) branchTraces.set(child, branch);
        }
      }
    }
    if (topK === 1 && best?.outcome === 'guaranteed-ko') {
      for (const line of next) {
        const branch = branchTraces.get(line);
        if (branch && branch.status === 'considered') {
          branch.status = 'rejected';
          branch.reason = 'Search stopped after finding a guaranteed knockout.';
        }
      }
      break;
    }
    const byProgress = (a: Line, b: Line) =>
      lastDefenderHp(a) - lastDefenderHp(b) ||
      lastAttackerHp(b) - lastAttackerHp(a);
    // Setup lines deal no damage yet, so they get their own slots instead of competing on HP dealt.
    const nextBeam = [
      ...next
        .filter((line) => line.setupUsed === 0 && !line.statusUsed)
        .sort(byProgress)
        .slice(0, BEAM_WIDTH * topK),
      ...next
        .filter((line) => line.setupUsed > 0 && !line.statusUsed)
        .sort(byProgress)
        .slice(0, SETUP_BEAM_WIDTH * topK),
      ...next
        .filter((line) => line.statusUsed)
        .sort(byProgress)
        .slice(0, SETUP_BEAM_WIDTH * topK),
    ];
    const retained = new Set(nextBeam);
    for (const line of next) {
      const branch = branchTraces.get(line);
      if (!branch || branch.status !== 'considered') continue;
      if (retained.has(line)) {
        branch.reason = 'Retained within the per-turn beam.';
      } else {
        branch.status = 'rejected';
        branch.reason = 'Pruned by the per-turn beam width.';
      }
    }
    beam = nextBeam;
    fallback = [...beam].sort(byProgress)[0] ?? fallback;
    fallbackTrace = fallback ? branchTraces.get(fallback) : fallbackTrace;
    if (beam.length === 0) break;
  }

  const fallbackHpRisk = fallback
    ? estimateLineFaintProbability(input, fallback, input.attackerRosterId)
    : undefined;
  const fallbackCandidate =
    fallback && fallbackHpRisk
      ? {
          attackerId: input.attackerRosterId,
          item,
          line: fallback,
          outcome: 'no-ko' as const,
          turns: MAX_TURNS,
          faintProbability: fallbackHpRisk.probability,
          hpDistribution: fallbackHpRisk.hpDistribution,
        }
      : undefined;
  const candidates = topDistinctCandidates(
    fallbackCandidate ? [...found, fallbackCandidate] : found,
    topK,
    input.attacker.item,
  );
  const retainedCandidates = new Set(candidates);
  for (const [candidate, candidateTrace] of candidateTraces) {
    if (!retainedCandidates.has(candidate)) {
      candidateTrace.status = 'rejected';
      candidateTrace.reason =
        'Not retained among the top distinct matchup outcomes.';
    } else if (candidate === candidates[0]) {
      candidateTrace.status = 'selected';
      candidateTrace.reason = `Best retained line: ${candidate.outcome} in ${candidate.turns} turn${candidate.turns === 1 ? '' : 's'}.`;
    } else {
      candidateTrace.status = 'considered';
      candidateTrace.reason =
        'Retained as an alternate distinct matchup outcome.';
    }
  }
  if (
    fallbackCandidate &&
    candidates.includes(fallbackCandidate) &&
    fallbackTrace
  ) {
    fallbackTrace.status =
      fallbackCandidate === candidates[0] ? 'selected' : 'considered';
    fallbackTrace.reason =
      fallbackCandidate === candidates[0]
        ? 'Selected as the highest-progress line within the search horizon.'
        : 'Retained as an alternate distinct no-knockout outcome.';
  }
  if (best && bestTrace && candidates[0] === best) {
    bestTrace.status = 'selected';
    bestTrace.reason = `Selected best line: ${best.outcome} in ${best.turns} turn${best.turns === 1 ? '' : 's'}.`;
  }
  return candidates;
}

function splitMoves(
  generation: BattleGeneration,
  moves: readonly BattlePlanMove[],
  targetTypes: readonly string[],
) {
  const data = Generations.get(generation);
  const damaging: BattlePlanMove[] = [];
  const setup: BattlePlanMove[] = [];
  const status: BattlePlanMove[] = [];
  for (const move of moves) {
    if (!move.name) continue;
    const category = data.moves.get(toID(move.name))?.category;
    if (category !== 'Status') damaging.push(move);
    else if (SETUP_MOVES[move.name]) setup.push(move);
    else {
      const inflicted = getInflictedStatus(
        generation,
        move.name,
        targetTypes,
        undefined,
      );
      // Sleep requires duration chance branches, which this search does not yet model.
      if (inflicted && inflicted !== 'slp') status.push(move);
    }
  }
  const categories = new Set(
    damaging.map((move) => data.moves.get(toID(move.name))?.category),
  );
  // Only keep setup that boosts a stat the damaging moves actually use.
  const relevant = setup.filter((move) => {
    const stats = Object.keys(SETUP_MOVES[move.name]);
    return stats.some(
      (stat) =>
        stat === 'spe' ||
        (stat === 'atk' && categories.has('Physical')) ||
        (stat === 'spa' && categories.has('Special')) ||
        stat === 'def' ||
        stat === 'spd',
    );
  });
  return { damaging, setup: relevant, status };
}

function planSegment(
  input: AutoPlanInput,
  items: readonly (string | undefined)[] | 'search',
  trace?: AutoPlanDecisionTraceEntry[],
  topK = 1,
): Candidate[] {
  const { damaging, setup, status } = splitMoves(
    input.generation,
    input.attackerMoves,
    input.defender.types,
  );
  if (damaging.length === 0) return [];
  const candidates =
    items === 'search'
      ? getCandidateItems(
          input,
          damaging.map((move) => move.name),
          input.availableItems,
        )
      : items;
  let best: Candidate | undefined;
  let bestItemTrace: AutoPlanDecisionTraceEntry | undefined;
  const found: Candidate[] = [];
  for (const item of candidates) {
    const itemCandidates = searchWithItem(
      input,
      item,
      damaging,
      setup,
      status,
      trace,
      topK,
    );
    const candidate = itemCandidates[0];
    found.push(...itemCandidates);
    const candidateCost = matchupCost(candidate);
    const entry = recordDecision(
      trace,
      'held item',
      item ?? 'no item',
      candidateCost,
      candidate ? lowestAttackerHp(candidate.line) : undefined,
      candidate ? 'considered' : 'rejected',
      candidate
        ? 'Scored against this matchup.'
        : 'No viable line with this item.',
    );
    if (candidate && isBetter(candidate, best, input.attacker.item)) {
      if (bestItemTrace) {
        bestItemTrace.status = 'rejected';
        bestItemTrace.reason = 'Superseded by a better item and move line.';
      }
      best = candidate;
      bestItemTrace = entry;
      if (entry) {
        entry.status = 'selected';
        entry.reason = 'Best item and move line for this matchup so far.';
      }
    } else if (entry && candidate) {
      entry.status = 'rejected';
      entry.reason =
        'A better item and move line already exists for this matchup.';
    }
  }
  const results = topDistinctCandidates(found, topK, input.attacker.item);
  if (best && results[0] !== best && bestItemTrace) {
    bestItemTrace.status = 'considered';
    bestItemTrace.reason = 'Retained as an alternate distinct matchup outcome.';
  }
  return results;
}

export function buildAutoPlan(input: AutoPlanInput): AutoPlanResult {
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
        safetyTierAchieved: tier,
        riskSources: allRiskSources,
        notes: [
          ...plan.notes,
          `Safety tier achieved: ${safetyTierLabel(tier)}.`,
          ...(unknownInfo.length
            ? [`Zero-risk was skipped because ${unknownInfo.join(' and ')}.`]
            : []),
          ...(tier === requested
            ? []
            : [
                `No plan met the requested ${requested} tier; returned the best line at ${tier}.`,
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
            'No risk-free line exists; try a less strict safety setting.',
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

function getRiskSourcesFromResults(
  results: readonly BattlePlanStepResult[],
): string[] {
  const sources = new Set<string>();
  let turn = 1;
  for (const step of results) {
    if (
      step.attackerHp.min === 0 &&
      step.action.actor === 'defender' &&
      step.action.type === 'move'
    ) {
      const damageType = step.action.move.isCrit
        ? 'critical hit'
        : 'damage roll';
      sources.add(
        `fainting to a ${damageType} from ${step.action.move.name} on turn ${turn}`,
      );
    }
    if (step.action.type === 'end-turn') turn++;
  }
  return [...sources];
}

function getRiskSourcesFromTrace(
  trace?: readonly AutoPlanDecisionTraceEntry[],
): string[] {
  return [
    ...new Set(
      (trace ?? [])
        .filter(
          (entry) =>
            (entry.decision.startsWith('opponent response') ||
              entry.decision.startsWith('switch response')) &&
            entry.status === 'rejected',
        )
        .map(
          (entry) =>
            `${entry.option.replace(/ \(.*$/, '')} is unsafe: ${entry.reason}`,
        ),
    ),
  ];
}

function conditionalOutcomesCompatible(lines: readonly Line[]): boolean {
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
      JSON.stringify(end.field) !== JSON.stringify(representativeEnd.field) ||
      end.attackerHp.min < representativeEnd.attackerHp.min
    ) {
      return false;
    }
  }
  return true;
}

function conditionalBattleStatesCompatible(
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
      JSON.stringify(end.field) === JSON.stringify(representativeEnd.field)
    );
  });
}

function appendConditionalContinuation(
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

/** Lower is better: outcome first, then turns, then leftover opposing HP and the HP the attacker keeps. */
function matchupCost(candidate: Candidate | undefined): number {
  if (!candidate) return (OUTCOME_RANK['no-ko'] + 1) * 100 + MAX_TURNS * 20;
  return (
    OUTCOME_RANK[candidate.outcome] * 100 +
    candidate.turns * 10 +
    lastDefenderHp(candidate.line) / 1000 -
    lastAttackerHp(candidate.line) / 10000
  );
}

/** Ranks a small item shortlist per Pokémon before whole-battle loadout trials. */
function rankLoadoutItemChoices(
  input: FullAutoPlanInput,
  available: readonly AvailableItem[] | undefined,
  trace: AutoPlanDecisionTraceEntry[],
): ItemLoadoutChoices {
  const { generation } = input;
  const scoringDefenders = [
    ...input.defenderRoster,
    ...(input.futureDefenderRoster ?? []),
  ];
  const defenderMoves = scoringDefenders.flatMap(entryMoves);
  const choices = new Map<string, readonly (string | undefined)[]>();

  for (const entry of input.attackerRoster) {
    const moves = entryMoves(entry);
    const { damaging, setup, status } = splitMoves(generation, moves, []);
    if (damaging.length === 0) continue;
    const items = [
      ...new Set([
        ...getCandidateItems(
          { generation, attacker: entry.combatant, defenderMoves },
          damaging.map((move) => move.name),
          available,
        ),
        ...input.attackerRoster.map((partyEntry) => partyEntry.combatant.item),
        undefined,
      ]),
    ];
    const costs = items.map((item) => {
      let lowestHp: number | undefined;
      let cost: CandidateCost = [0, 0, 0, 0, 0, 0, 0];
      let traceCost = 0;
      for (const defender of scoringDefenders) {
        const candidate = searchWithItem(
          {
            generation,
            attacker: entry.combatant,
            defender: defender.combatant,
            field: input.field,
            attackerRoster: [entry],
            defenderRoster: [defender],
            attackerRosterId: entry.id,
            defenderRosterId: defender.id,
            attackerMoves: moves,
            defenderMoves: entryMoves(defender),
            useRunAndBunAi: input.useRunAndBunAi,
            safety: input.safety,
          },
          item,
          damaging,
          setup,
          status,
          [],
        )[0];
        if (candidate) {
          const hp = lowestAttackerHp(candidate.line);
          if (hp !== undefined) lowestHp = Math.min(lowestHp ?? hp, hp);
        }
        cost = addCosts(cost, candidateCost(candidate));
        traceCost += matchupCost(candidate);
      }
      return { item, cost, traceCost, lowestHp };
    });
    const rankedCosts = [...costs].sort(
      (a, b) =>
        compareCosts(a.cost, b.cost) ||
        Number(b.item === entry.combatant.item) -
          Number(a.item === entry.combatant.item),
    );
    const shortlist = rankedCosts
      .slice(0, LOADOUT_SHORTLIST_SIZE)
      .map(({ item }) => item);
    for (const item of [entry.combatant.item, undefined]) {
      if (!shortlist.includes(item)) shortlist.push(item);
    }
    choices.set(entry.id, shortlist);
    rankedCosts.forEach(({ item, traceCost, lowestHp }, rank) => {
      recordDecision(
        trace,
        'isolated item shortlist',
        `${entry.label}: ${item ?? 'no item'}`,
        traceCost,
        lowestHp,
        'considered',
        `Ranked ${rank + 1} by isolated matchup scores; whole-battle trials decide whether to assign it.`,
      );
    });
  }
  return choices;
}

interface BattleState {
  actions: BattlePlanAction[];
  results: BattlePlanStepResult[];
  leadId: string;
  attackerId: string;
  defenderId: string;
  attackerFirstTurnOut: boolean;
  defenderFirstTurnOut: boolean;
  /** Last known HP per roster id; absent means untouched. */
  hp: ReadonlyMap<string, number>;
  /** Probability distribution of each party member's HP. */
  hpDistributions: ReadonlyMap<string, AutoPlanHpDistribution>;
  fainted: ReadonlySet<string>;
  faintProbability: number;
  outcome: AutoPlanOutcome;
  notes: string[];
  finished: boolean;
  conditionalPlan?: AutoPlanConditionalPlan;
}

/**
 * Plans the whole battle with a bounded beam across matchup states. Switching in costs a turn, and
 * the AI's replacement is predicted after each KO.
 * Held items are prepared before the fight and optimized against the full opponent sequence.
 */
export function buildFullAutoPlan(input: FullAutoPlanInput): AutoPlanResult {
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
  const nodeBudgetPerWidth = Math.max(
    1,
    Math.floor(MAX_FULL_PLAN_SEARCH_NODES / beamWidths.length),
  );
  let last: AutoPlanResult | undefined;
  const attemptedTrace: AutoPlanDecisionTraceEntry[] = [];
  for (const tier of tiers) {
    let bestForTier: AutoPlanResult | undefined;
    for (const width of beamWidths) {
      const planInput = { ...input, safety: tier, beamWidth: width };
      const plan =
        width === requestedWidth
          ? optimizeFullBattleLoadout(planInput, nodeBudgetPerWidth)
          : buildFullAutoPlanAtSafety(
              planInput,
              nodeBudgetPerWidth,
              new Map(),
              new Map(),
            );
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
      return {
        ...plan,
        decisionTrace: attemptedTrace,
        safetyTierAchieved: tier,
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
          `Safety tier achieved: ${safetyTierLabel(tier)}.`,
          ...(unknownInfo.length
            ? [`Zero-risk was skipped because ${unknownInfo.join(' and ')}.`]
            : []),
          ...(tier === requested
            ? []
            : [
                `No plan met the requested ${requested} tier; returned the best line at ${tier}.`,
                ...allRiskSources.map((source) => `Risk source: ${source}`),
              ]),
        ],
      };
    }
  }
  return last!;
}

function buildFullAutoPlanAtSafety(
  input: FullAutoPlanInput,
  searchNodeBudget = MAX_FULL_PLAN_SEARCH_NODES,
  loadoutOverride?: ReadonlyMap<string, string | undefined>,
  loadoutChoices?: ItemLoadoutChoices,
): AutoPlanResult {
  const { generation } = input;
  const beamWidth = Number.isFinite(input.beamWidth)
    ? Math.max(1, Math.min(10, Math.floor(input.beamWidth!)))
    : 3;
  const decisionTrace: AutoPlanDecisionTraceEntry[] = [];
  const strict = input.safety === 'no-death' || input.safety === 'crit-safe';
  const findEntry = (roster: readonly BattlePlanRosterEntry[], id: string) =>
    roster.find((entry) => entry.id === id);
  const start = findEntry(input.attackerRoster, input.attackerRosterId);
  const opponent = findEntry(input.defenderRoster, input.defenderRosterId);
  const failed: AutoPlanResult = {
    actions: [],
    attackerItem: start?.combatant.item,
    outcome: 'no-ko',
    turns: 0,
    notes: [
      'Unable to calculate a plan.',
      'Assumes all moves hit; move accuracy is not modeled.',
    ],
    itemChanges: {},
    decisionTrace,
  };
  if (!start || !opponent) return failed;

  const loadout = input.initialPartyState
    ? { items: new Map<string, string | undefined>(), choices: new Map() }
    : {
        items: new Map(loadoutOverride ?? []),
        choices:
          loadoutChoices ??
          rankLoadoutItemChoices(input, input.availableItems, decisionTrace),
      };
  const attackerRoster = input.attackerRoster.map((entry) =>
    loadout.items.has(entry.id)
      ? {
          ...entry,
          combatant: { ...entry.combatant, item: loadout.items.get(entry.id) },
        }
      : entry,
  );
  input = { ...input, attackerRoster };
  // Width 1 picks a lead from its first matchup; wider beams carry the lead as a battle state.
  const availableStarts = attackerRoster.filter((entry) => {
    const state = input.initialPartyState?.[entry.id];
    return !(state?.maxHp !== undefined && state.hp.max === 0);
  });
  if (availableStarts.length === 0) {
    return {
      ...failed,
      notes: [
        'No available party member can start this fight.',
        'Assumes all moves hit; move accuracy is not modeled.',
      ],
    };
  }
  let planStart =
    availableStarts.find((entry) => entry.id === start.id) ??
    availableStarts[0];
  const startingState = input.initialPartyState?.[start.id];
  const canChooseLead =
    !input.lockStartingAttacker ||
    (startingState?.maxHp !== undefined && startingState.hp.max === 0);
  const leadCandidates = canChooseLead ? availableStarts : [planStart];
  const matchupAnalyses = new Map<string, MatchupAnalysis>();
  const matchupMatrix: Record<
    string,
    Record<string, AutoPlanMatchupEstimate>
  > = {};
  const answerSets = new Map<string, string[]>();
  const defenderMovesById = new Map(
    input.defenderRoster.map((entry) => [entry.id, entryMoves(entry)]),
  );
  const speedOf = (
    combatant: BattleCombatant,
    side: 'attacker' | 'defender',
  ) => {
    try {
      return calculateBattleSpeed({
        generation,
        combatant,
        field: input.field,
        side,
      });
    } catch {
      return 0;
    }
  };
  for (const defenderEntry of input.defenderRoster) {
    const answers: string[] = [];
    const opponentMoves = defenderMovesById.get(defenderEntry.id) ?? [];
    matchupMatrix[defenderEntry.id] = {};
    for (const attackerEntry of input.attackerRoster) {
      const moves = entryMoves(attackerEntry);
      const attackBreakdowns = cachedBattleCalcBreakdowns({
        generation,
        attacker: attackerEntry.combatant,
        defender: defenderEntry.combatant,
        field: input.field,
        moves,
      });
      const bestAttack = attackBreakdowns
        .map((breakdown) => ({
          move: moves[breakdown.slotIndex],
          damage: breakdown.details?.possibleDamage.at(-1) ?? 0,
        }))
        .sort((a, b) => b.damage - a.damage)[0];
      const maxDamage = bestAttack?.damage ?? 0;
      const attackDetails = attackBreakdowns[0]?.details;
      const defenderHp =
        defenderEntry.combatant.currentHp > 0
          ? defenderEntry.combatant.currentHp
          : (attackDetails?.defenderMaxHp ?? 0);
      const turnsToKo =
        maxDamage > 0 ? Math.max(1, Math.ceil(defenderHp / maxDamage)) : null;
      const rankedDefenderMoves = rankDefenderMoves({
        generation,
        ai: defenderEntry.combatant,
        player: attackerEntry.combatant,
        field: input.field,
        aiMoves: opponentMoves,
        playerMoves: moves,
        firstTurnOut: true,
        berry: 'no',
        useRunAndBunAi: input.useRunAndBunAi,
      });
      const attackerPriority = bestAttack?.move
        ? getMovePriority(generation, bestAttack.move.name)
        : 0;
      const responseMoves = selectDefenderMoves(
        rankedDefenderMoves,
        input.safety,
      );
      const responseRisks = responseMoves.map((move) => {
        const worstMove = worstCaseMove(generation, move, input.safety);
        const incomingMove =
          input.safety === 'crit-safe'
            ? { ...worstMove, isCrit: true }
            : worstMove;
        const incomingDamage =
          cachedBattleCalcBreakdowns({
            generation,
            attacker: defenderEntry.combatant,
            defender: attackerEntry.combatant,
            field: input.field,
            moves: [incomingMove],
          })[0]?.details?.possibleDamage.at(-1) ?? 0;
        const defenderPriority = getMovePriority(generation, move.name);
        const playerFirst =
          attackerPriority !== defenderPriority
            ? attackerPriority > defenderPriority
            : speedOf(attackerEntry.combatant, 'attacker') >
              speedOf(defenderEntry.combatant, 'defender');
        const turns =
          turnsToKo === null
            ? MAX_TURNS
            : Math.max(0, turnsToKo - (playerFirst ? 1 : 0));
        return {
          damage: incomingDamage,
          lostHp: incomingDamage * turns,
          move,
          playerFirst,
        };
      });
      const worstResponse = responseRisks.sort(
        (a, b) => b.lostHp - a.lostHp,
      )[0];
      const opponentDamage = worstResponse?.damage ?? 0;
      const playerMovesFirst = worstResponse?.playerFirst ?? true;
      const currentHp =
        input.initialPartyState?.[attackerEntry.id]?.hp.min ??
        (attackerEntry.combatant.currentHp > 0
          ? attackerEntry.combatant.currentHp
          : (attackDetails?.attackerMaxHp ?? 0));
      const initialState = input.initialPartyState?.[attackerEntry.id];
      const available =
        initialState?.maxHp === undefined || initialState.hp.max > 0;
      const hpLostToWorstResponse = worstResponse?.lostHp ?? 0;
      const safe = available && hpLostToWorstResponse < currentHp;
      const estimate: MatchupAnalysis = {
        turnsToKo,
        safe,
        playerMovesFirst,
        bestMove: bestAttack?.move?.name,
        maxDamage,
        opponentDamage,
        attackerMaxHp: attackDetails?.attackerMaxHp ?? currentHp,
        defenderMaxHp: attackDetails?.defenderMaxHp ?? defenderHp,
      };
      matchupAnalyses.set(
        `${attackerEntry.id}\u0000${defenderEntry.id}`,
        estimate,
      );
      matchupMatrix[defenderEntry.id][attackerEntry.id] = {
        turnsToKo,
        safe,
        playerMovesFirst,
        bestMove: estimate.bestMove,
      };
      if (safe && turnsToKo !== null) answers.push(attackerEntry.id);
      recordDecision(
        decisionTrace,
        `matchup estimate vs ${defenderEntry.label}`,
        `${attackerEntry.label} (${attackerEntry.id})`,
        turnsToKo ?? Number.MAX_SAFE_INTEGER,
        Math.max(0, currentHp - hpLostToWorstResponse),
        safe ? 'considered' : 'rejected',
        safe
          ? `${turnsToKo} turn${turnsToKo === 1 ? '' : 's'} to KO; ${playerMovesFirst ? 'moves first' : 'opponent moves first'}.`
          : `No safe answer: ${turnsToKo === null ? 'no damaging move' : `a considered opponent response can deal ${opponentDamage} damage per turn`}.`,
      );
    }
    answerSets.set(defenderEntry.id, answers);
  }
  const bossOpponent = [...input.defenderRoster]
    .sort(
      (a, b) =>
        (answerSets.get(a.id)?.length ?? 0) -
          (answerSets.get(b.id)?.length ?? 0) ||
        input.defenderRoster.indexOf(b) - input.defenderRoster.indexOf(a),
    )
    .at(0);
  const answerSetsOutput = Object.fromEntries(
    [...answerSets].map(([id, ids]) => [id, ids]),
  );
  const leadCosts =
    beamWidth === 1
      ? leadCandidates.map((entry) => {
          const candidate = planSegment(
            {
              generation,
              attacker: entry.combatant,
              defender: opponent.combatant,
              field: input.field,
              attackerRoster: [entry],
              defenderRoster: [opponent],
              attackerRosterId: entry.id,
              defenderRosterId: opponent.id,
              attackerMoves: entryMoves(entry),
              defenderMoves: entryMoves(opponent),
              useRunAndBunAi: input.useRunAndBunAi,
              safety: input.safety,
              initialPartyState: input.initialPartyState,
            },
            [entry.combatant.item],
            decisionTrace,
          )[0];
          const baseCost = candidateCost(candidate);
          const bossAnswers = bossOpponent
            ? (answerSets.get(bossOpponent.id) ?? [])
            : [];
          const initialHp =
            input.initialPartyState?.[entry.id]?.hp.min ??
            entry.combatant.currentHp;
          const lowestHp = candidate?.line.results.length
            ? (lowestAttackerHp(candidate.line) ?? initialHp)
            : initialHp;
          const preservesBossAnswer =
            bossOpponent?.id !== opponent.id &&
            bossAnswers.length === 1 &&
            bossAnswers[0] === entry.id;
          const reservePenalty = preservesBossAnswer
            ? Math.max(0, initialHp - lowestHp) / Math.max(1, initialHp)
            : 0;
          const cost: CandidateCost = [
            baseCost[0],
            baseCost[1] + reservePenalty,
            baseCost[2],
            baseCost[3],
            baseCost[4],
            baseCost[5],
            baseCost[6],
          ];
          const entryTrace = recordDecision(
            decisionTrace,
            'lead selection',
            `${entry.label} (${entry.id})`,
            matchupCost(candidate),
            lowestHp,
            'considered',
            preservesBossAnswer && reservePenalty > 0
              ? 'Scored against the first opponent while reserving the only safe answer to the boss.'
              : 'Scored against the first opposing Pokémon.',
          );
          return { entry, cost, trace: entryTrace };
        })
      : [];
  if (beamWidth > 1 && canChooseLead) {
    for (const entry of leadCandidates) {
      recordDecision(
        decisionTrace,
        'lead selection',
        `${entry.label} (${entry.id})`,
        0,
        input.initialPartyState?.[entry.id]?.hp.min,
        'considered',
        'Kept as a starting branch for whole-battle beam search.',
      );
    }
  }
  let leadCost =
    leadCosts.find(({ entry }) => entry.id === planStart.id)?.cost ??
    candidateCost(undefined);
  if (beamWidth === 1 && canChooseLead) {
    for (const { entry, cost } of leadCosts) {
      if (entry.id === planStart.id) continue;
      if (compareCosts(cost, leadCost) < 0) {
        planStart = entry;
        leadCost = cost;
      }
    }
  }
  for (const { entry, trace } of leadCosts) {
    if (!trace) continue;
    trace.status = entry.id === planStart.id ? 'selected' : 'rejected';
    trace.reason =
      entry.id === planStart.id
        ? 'Selected as the lead for the first matchup.'
        : canChooseLead
          ? 'A lower-cost lead was preferred for the first matchup.'
          : 'Starting lead is locked for the continued fight.';
  }
  if (beamWidth === 1 && planStart.id !== start.id) {
    input = { ...input, attackerRosterId: planStart.id };
  }

  const simulate = (actions: BattlePlanAction[], leadId = planStart.id) =>
    buildBattlePlanResults({
      generation,
      attacker: findEntry(input.attackerRoster, leadId)!.combatant,
      defender: opponent.combatant,
      field: input.field,
      actions,
      attackerRoster: input.attackerRoster,
      defenderRoster: input.defenderRoster,
      attackerRosterId: leadId,
      defenderRosterId: input.defenderRosterId,
      initialPartyState: input.initialPartyState,
    });

  const advance = (
    previous: BattleState,
    added: BattlePlanAction[],
    attackerId = previous.attackerId,
    defenderId = previous.defenderId,
  ): BattleState => {
    const actions = [...previous.actions, ...added];
    const results = simulate(actions, previous.leadId);
    const last = results.at(-1);
    const hp = new Map(previous.hp);
    const hpDistributions = new Map(previous.hpDistributions);
    const fainted = new Set(previous.fainted);
    if (last) {
      if (last.attackerHp.max === 0) fainted.add(attackerId);
      else hp.set(attackerId, Math.max(1, last.attackerHp.min));
      if (last.defenderHp.max === 0) fainted.add(defenderId);
      else hp.set(defenderId, Math.max(1, last.defenderHp.max));
    }
    const defenderSwitchedIn = added.some(
      (action) => action.actor === 'defender' && action.type === 'switch',
    );
    const attackerSwitchedIn = added.some(
      (action) => action.actor === 'attacker' && action.type === 'switch',
    );
    const turnEnded = added.some(
      (action) => action.type === 'end-turn' && !action.replacement,
    );
    return {
      actions,
      results,
      leadId: previous.leadId,
      attackerId,
      defenderId,
      attackerFirstTurnOut: attackerSwitchedIn
        ? true
        : turnEnded
          ? false
          : previous.attackerFirstTurnOut,
      defenderFirstTurnOut: defenderSwitchedIn
        ? true
        : turnEnded
          ? false
          : previous.defenderFirstTurnOut,
      hp,
      hpDistributions,
      fainted,
      faintProbability: previous.faintProbability,
      outcome: previous.outcome,
      notes: previous.notes,
      finished: previous.finished,
      conditionalPlan: previous.conditionalPlan,
    };
  };

  const snapshot = (
    entry: BattlePlanRosterEntry,
    state: BattleState,
  ): BattlePlanRosterEntry => {
    const last = state.results.at(-1);
    const distribution = state.hpDistributions.get(entry.id);
    const expectedHp = distribution
      ? [...distribution].reduce(
          (sum, [hp, probability]) => sum + hp * probability,
          0,
        )
      : undefined;
    return {
      ...entry,
      combatant: {
        ...entry.combatant,
        currentHp:
          input.safety === 'any' && expectedHp !== undefined
            ? Math.max(1, Math.round(expectedHp))
            : (state.hp.get(entry.id) ?? entry.combatant.currentHp),
        status:
          last && entry.id in last.statuses
            ? last.statuses[entry.id]
            : (input.initialPartyState?.[entry.id]?.status ??
              entry.combatant.status),
        boosts: last?.boosts[entry.id] ?? entry.combatant.boosts,
        item:
          last?.items[entry.id] === 'consumed'
            ? undefined
            : entry.combatant.item,
      },
    };
  };

  const defenderMovesFor = (state: BattleState) => {
    const ai = findEntry(input.defenderRoster, state.defenderId)!;
    const player = findEntry(input.attackerRoster, state.attackerId)!;
    const aiLive = snapshot(ai, state).combatant;
    const playerLive = snapshot(player, state).combatant;
    const aiMoves = entryMoves(ai);
    const ranked = rankDefenderMoves({
      generation,
      ai: aiLive,
      player: playerLive,
      field: state.results.at(-1)?.field ?? input.field,
      aiMoves,
      playerMoves: entryMoves(player),
      firstTurnOut: state.defenderFirstTurnOut,
      berry: state.results.at(-1)?.eatenBerries[ai.id] ?? 'no',
      useRunAndBunAi: input.useRunAndBunAi,
    });
    return selectDefenderMoves(ranked, input.safety);
  };

  const alive = (
    roster: readonly BattlePlanRosterEntry[],
    state: BattleState,
  ) => roster.filter((entry) => !state.fainted.has(entry.id));
  const carriedPartyIds = new Set(
    input.initialPartyState
      ? input.attackerRoster
          .filter((entry) => entry.source === 'party')
          .map((entry) => entry.id)
      : [],
  );
  if (input.initialPartyState) carriedPartyIds.add(input.attackerRosterId);

  const initialHpDistribution = new Map(
    input.attackerRoster.map((entry) => {
      const carried = input.initialPartyState?.[entry.id];
      const maxHp =
        carried?.maxHp ??
        Math.max(
          0,
          ...input.defenderRoster.map(
            (defenderEntry) =>
              matchupAnalyses.get(`${entry.id}\u0000${defenderEntry.id}`)
                ?.attackerMaxHp ?? 0,
          ),
        );
      const initialRange =
        carried?.hp ??
        (entry.combatant.currentHp > 0
          ? {
              min: entry.combatant.currentHp,
              max: entry.combatant.currentHp,
            }
          : { min: maxHp, max: maxHp });
      return [entry.id, hpDistributionFromRange(initialRange, maxHp)] as const;
    }),
  );
  const initialState = (leadId: string): BattleState => ({
    actions: [],
    results: [],
    leadId,
    attackerId: leadId,
    defenderId: input.defenderRosterId,
    attackerFirstTurnOut: true,
    defenderFirstTurnOut: true,
    hp: new Map(
      Object.entries(input.initialPartyState ?? {}).map(([id, member]) => [
        id,
        member.maxHp !== undefined && member.hp.max === 0
          ? 0
          : Math.max(1, member.hp.min),
      ]),
    ),
    hpDistributions: new Map(initialHpDistribution),
    fainted: new Set(
      Object.entries(input.initialPartyState ?? {})
        .filter(
          ([, member]) => member.maxHp !== undefined && member.hp.max === 0,
        )
        .map(([id]) => id),
    ),
    faintProbability: 0,
    outcome: 'guaranteed-ko',
    notes: [],
    finished: false,
  });
  let states =
    beamWidth > 1 && canChooseLead
      ? leadCandidates.map((entry) => initialState(entry.id))
      : [initialState(planStart.id)];
  const notes: string[] = [];
  notes.push(
    'Held items are prepared before battle; bag items are not used mid-fight.',
  );
  if (input.initialPartyState) {
    notes.push('Carried HP, status, and held-item condition are preserved.');
  } else if (loadout.items.size === 0) {
    notes.push(
      input.availableItems
        ? 'No item in your bag improves on what the party already holds.'
        : 'Current held items already suit the plan.',
    );
  } else if (!input.availableItems) {
    notes.push('No bag is loaded, so item stock is treated as unlimited.');
  }
  const limit = (input.attackerRoster.length + input.defenderRoster.length) * 4;

  const expectedHp = (
    distribution: AutoPlanHpDistribution | undefined,
    fallback: number,
  ) =>
    distribution
      ? [...distribution].reduce(
          (sum, [hp, probability]) => sum + hp * probability,
          0,
        )
      : fallback;
  const safeAnswersFor = (defenderId: string, state: BattleState) => {
    const defenderEntry = findEntry(input.defenderRoster, defenderId);
    if (!defenderEntry) return [];
    const defenderHp =
      state.hp.get(defenderId) ?? defenderEntry.combatant.currentHp;
    return input.attackerRoster
      .filter((entry) => !state.fainted.has(entry.id))
      .filter((entry) => {
        const analysis = matchupAnalyses.get(`${entry.id}\u0000${defenderId}`);
        if (!analysis || analysis.maxDamage <= 0) return false;
        const turnsToKo = Math.max(
          1,
          Math.ceil(defenderHp / analysis.maxDamage),
        );
        const opponentTurns = Math.max(
          0,
          turnsToKo - (analysis.playerMovesFirst ? 1 : 0),
        );
        const fallbackHp =
          state.hp.get(entry.id) ??
          input.initialPartyState?.[entry.id]?.hp.min ??
          (entry.combatant.currentHp > 0
            ? entry.combatant.currentHp
            : analysis.attackerMaxHp);
        const playerHp =
          input.safety === 'any'
            ? expectedHp(state.hpDistributions.get(entry.id), fallbackHp)
            : fallbackHp;
        return analysis.opponentDamage * opponentTurns < playerHp;
      })
      .map((entry) => entry.id);
  };
  const stateCost = (state: BattleState): BattleCost => {
    const partyFaints = input.attackerRoster.reduce(
      (count, entry) => count + (state.fainted.has(entry.id) ? 1 : 0),
      0,
    );
    const remainingOpponents = alive(input.defenderRoster, state);
    let answerSetLoss = 0;
    let weightedHpLost = 0;
    const safeAnswers = new Map(
      remainingOpponents.map((entry) => [
        entry.id,
        safeAnswersFor(entry.id, state),
      ]),
    );
    for (const defenderEntry of remainingOpponents) {
      const initialCount = answerSets.get(defenderEntry.id)?.length ?? 0;
      if (initialCount === 0) continue;
      answerSetLoss += Math.max(
        0,
        initialCount - (safeAnswers.get(defenderEntry.id)?.length ?? 0),
      );
    }
    for (const entry of input.attackerRoster) {
      const maxHp = Math.max(
        0,
        ...input.defenderRoster.map(
          (defenderEntry) =>
            matchupAnalyses.get(`${entry.id}\u0000${defenderEntry.id}`)
              ?.attackerMaxHp ?? 0,
        ),
      );
      const initialHp = expectedHp(
        initialHpDistribution.get(entry.id),
        input.initialPartyState?.[entry.id]?.hp.min ??
          (entry.combatant.currentHp > 0 ? entry.combatant.currentHp : maxHp),
      );
      const currentHp = expectedHp(
        state.hpDistributions.get(entry.id),
        state.hp.get(entry.id) ?? initialHp,
      );
      const hpLost = Math.max(0, initialHp - currentHp);
      if (hpLost === 0) continue;
      let usefulness = 0;
      for (const defenderEntry of remainingOpponents) {
        const analysis = matchupAnalyses.get(
          `${entry.id}\u0000${defenderEntry.id}`,
        );
        if (!analysis || analysis.maxDamage <= 0) continue;
        const answers = safeAnswers.get(defenderEntry.id) ?? [];
        usefulness += answers.includes(entry.id)
          ? 1 / Math.max(1, answers.length)
          : 0.1;
      }
      weightedHpLost += hpLost * usefulness;
    }
    const itemStates = state.results.at(-1)?.items ?? {};
    const resourcesSpent = input.attackerRoster.reduce((count, entry) => {
      const itemState =
        itemStates[entry.id] ?? input.initialPartyState?.[entry.id]?.itemState;
      return count + (itemState && itemState !== 'held' ? 1 : 0);
    }, 0);
    const turns = state.actions.filter(
      (action) => action.type === 'end-turn',
    ).length;
    return [
      partyFaints,
      state.faintProbability,
      answerSetLoss,
      resourcesSpent,
      weightedHpLost,
      turns,
    ];
  };
  const remainingTurnsHeuristic = (state: BattleState) =>
    alive(input.defenderRoster, state).reduce((total, defenderEntry) => {
      const estimates = input.attackerRoster
        .filter((entry) => !state.fainted.has(entry.id))
        .map((entry) =>
          matchupAnalyses.get(`${entry.id}\u0000${defenderEntry.id}`),
        )
        .filter(
          (estimate): estimate is MatchupAnalysis =>
            estimate !== undefined && estimate.maxDamage > 0,
        );
      if (estimates.length === 0) return total;
      const defenderHp =
        state.hp.get(defenderEntry.id) ??
        (defenderEntry.combatant.currentHp > 0
          ? defenderEntry.combatant.currentHp
          : (estimates[0]?.defenderMaxHp ?? 0));
      const bestDamagePerTurn = Math.max(
        ...estimates.map((estimate) => estimate.maxDamage),
      );
      // Allow a one-turn KO so setup cannot make this heuristic overestimate.
      const optimisticDamageBound = Math.max(defenderHp, bestDamagePerTurn);
      return (
        total +
        (optimisticDamageBound > 0
          ? Math.ceil(defenderHp / optimisticDamageBound)
          : 0)
      );
    }, 0);
  const compareStates = (a: BattleState, b: BattleState) => {
    const aCost = stateCost(a);
    const bCost = stateCost(b);
    let costOrder: number;
    if (beamWidth === 1) {
      costOrder = compareCosts(aCost, bCost);
      if (costOrder === 0) {
        costOrder = remainingTurnsHeuristic(a) - remainingTurnsHeuristic(b);
      }
    } else {
      costOrder = compareCosts(
        [...aCost.slice(0, -1), aCost.at(-1)! + remainingTurnsHeuristic(a)],
        [...bCost.slice(0, -1), bCost.at(-1)! + remainingTurnsHeuristic(b)],
      );
    }
    if (costOrder !== 0) return costOrder;
    if (a.finished !== b.finished) return a.finished ? 1 : -1;
    return 0;
  };

  const stateKey = (state: BattleState) => {
    const last = state.results.at(-1);
    return JSON.stringify({
      leadId: state.leadId,
      attackerId: state.attackerId,
      defenderId: state.defenderId,
      hp: [...state.hp].sort(([a], [b]) => a.localeCompare(b)),
      hpDistributions: [...state.hpDistributions]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, distribution]) => [
          id,
          [...distribution].sort(([a], [b]) => a - b),
        ]),
      fainted: [...state.fainted].sort(),
      statuses: last?.statuses,
      items: last?.items,
      boosts: last?.boosts,
      field: last?.field,
      attackerFirstTurnOut: state.attackerFirstTurnOut,
      defenderFirstTurnOut: state.defenderFirstTurnOut,
      faintProbability: state.faintProbability,
      outcome: state.outcome,
      finished: state.finished,
    });
  };
  const stateDominanceKey = (state: BattleState) => {
    const last = state.results.at(-1);
    return JSON.stringify({
      leadId: state.leadId,
      attackerId: state.attackerId,
      defenderId: state.defenderId,
      fainted: [...state.fainted].sort(),
      statuses: last?.statuses,
      items: last?.items,
      eatenBerries: last?.eatenBerries,
      unburdenActive: last?.unburdenActive,
      boosts: last?.boosts,
      field: last?.field ?? input.field,
      attackerFirstTurnOut: state.attackerFirstTurnOut,
      defenderFirstTurnOut: state.defenderFirstTurnOut,
      outcome: state.outcome,
      finished: state.finished,
    });
  };
  const stateHp = (entry: BattlePlanRosterEntry, state: BattleState) => {
    const carriedHp = input.initialPartyState?.[entry.id]?.hp.min;
    if (state.hp.has(entry.id)) return state.hp.get(entry.id)!;
    if (carriedHp !== undefined) return carriedHp;
    if (entry.combatant.currentHp > 0) return entry.combatant.currentHp;
    const analysis = input.defenderRoster
      .map((defenderEntry) =>
        matchupAnalyses.get(`${entry.id}\u0000${defenderEntry.id}`),
      )
      .find((estimate) => estimate !== undefined);
    return analysis?.attackerMaxHp ?? 0;
  };
  const partyHpDistribution = (
    entry: BattlePlanRosterEntry,
    state: BattleState,
  ) =>
    state.hpDistributions.get(entry.id) ??
    new Map([[stateHp(entry, state), 1]]);
  const stochasticallyNoWorse = (
    a: AutoPlanHpDistribution,
    b: AutoPlanHpDistribution,
  ) => {
    const thresholds = new Set([...a.keys(), ...b.keys()]);
    return [...thresholds].every((threshold) => {
      const aSurvival = [...a].reduce(
        (sum, [hp, probability]) => sum + (hp >= threshold ? probability : 0),
        0,
      );
      const bSurvival = [...b].reduce(
        (sum, [hp, probability]) => sum + (hp >= threshold ? probability : 0),
        0,
      );
      return aSurvival + 1e-12 >= bSurvival;
    });
  };
  const dominates = (a: BattleState, b: BattleState) => {
    if (stateDominanceKey(a) !== stateDominanceKey(b)) return false;
    if (compareCosts(stateCost(a), stateCost(b)) > 0) return false;
    const partyHpNoWorse = input.attackerRoster.every((entry) =>
      stochasticallyNoWorse(
        partyHpDistribution(entry, a),
        partyHpDistribution(entry, b),
      ),
    );
    const opponentHpNoWorse = input.defenderRoster.every((entry) => {
      const aHp = a.hp.get(entry.id) ?? entry.combatant.currentHp;
      const bHp = b.hp.get(entry.id) ?? entry.combatant.currentHp;
      return aHp <= bHp;
    });
    return partyHpNoWorse && opponentHpNoWorse;
  };
  const transpositionTable = new Map<string, BattleState>();
  const dominanceTable = new Map<string, BattleState[]>();
  const retainBestStates = (candidates: readonly BattleState[]) => {
    const unique = new Map<string, BattleState>();
    for (const candidate of candidates) {
      const key = stateKey(candidate);
      const previous = unique.get(key);
      if (!previous || compareStates(candidate, previous) < 0) {
        unique.set(key, candidate);
      }
    }
    let ranked = [...unique.values()].sort(compareStates);
    if (beamWidth > 1) {
      const retainedForDominance: BattleState[] = [];
      ranked = ranked.filter((candidate) => {
        const key = stateKey(candidate);
        const previous = transpositionTable.get(key);
        if (previous && compareStates(previous, candidate) <= 0) return false;
        const structuralKey = stateDominanceKey(candidate);
        const priorStates = [
          ...(dominanceTable.get(structuralKey) ?? []),
          ...retainedForDominance.filter(
            (state) => stateDominanceKey(state) === structuralKey,
          ),
        ];
        if (priorStates.some((state) => dominates(state, candidate))) {
          return false;
        }
        retainedForDominance.push(candidate);
        return true;
      });
    }
    const retained: BattleState[] = [];
    const retainedSet = new Set<BattleState>();
    const leads = new Set<string>();
    for (const candidate of ranked) {
      if (leads.has(candidate.leadId)) continue;
      retained.push(candidate);
      retainedSet.add(candidate);
      leads.add(candidate.leadId);
      if (retained.length === beamWidth) break;
    }
    if (retained.length < beamWidth) {
      for (const candidate of ranked) {
        if (retainedSet.has(candidate)) continue;
        retained.push(candidate);
        if (retained.length === beamWidth) break;
      }
    }
    if (beamWidth > 1) {
      for (const state of retained) {
        transpositionTable.set(stateKey(state), state);
        const key = stateDominanceKey(state);
        const previous = dominanceTable.get(key) ?? [];
        dominanceTable.set(key, [
          ...previous.filter((other) => !dominates(state, other)),
          state,
        ]);
      }
    }
    return retained;
  };

  let searchNodes = 0;
  let nodeBudgetReached = false;
  for (let iteration = 0; iteration < limit; iteration++) {
    const expanded: BattleState[] = [];
    const stateTraces = new Map<BattleState, AutoPlanDecisionTraceEntry>();
    stateExpansion: for (const state of states) {
      if (state.finished) {
        expanded.push(state);
        continue;
      }
      const defenderLeft = alive(input.defenderRoster, state);
      const usedAttackerIds = new Set([
        ...carriedPartyIds,
        state.leadId,
        ...state.actions.flatMap((action) =>
          action.actor === 'attacker' && action.type === 'switch'
            ? [action.targetPokemonId]
            : [],
        ),
      ]);
      const attackerLeft = alive(input.attackerRoster, state).filter(
        (entry) =>
          usedAttackerIds.has(entry.id) ||
          usedAttackerIds.size < MAX_PARTY_SIZE,
      );
      if (defenderLeft.length === 0) {
        expanded.push(state);
        continue;
      }
      if (attackerLeft.length === 0) {
        expanded.push({
          ...state,
          outcome: 'no-ko',
          notes: [
            ...state.notes,
            'Every party member faints before the battle is won.',
          ],
          finished: true,
        });
        continue;
      }

      const attackerFainted = state.fainted.has(state.attackerId);
      if (state.fainted.has(state.defenderId)) {
        const playerEntry = findEntry(input.attackerRoster, state.attackerId)!;
        const player = snapshot(playerEntry, state).combatant;
        const candidates = defenderLeft.map((entry) => snapshot(entry, state));
        const ranked = input.useRunAndBunAi
          ? chooseAiSwitchIn({
              generation,
              player,
              playerHp: player.currentHp,
              playerMoves: entryMoves(playerEntry).map((move) => move.name),
              field: state.results.at(-1)?.field ?? input.field,
              candidates: candidates.map((entry) => ({
                id: entry.id,
                combatant: entry.combatant,
                moves: entry.moves.map((move) => move.name),
              })),
            })
          : [];
        const nextDefender = ranked[0]?.id ?? defenderLeft[0].id;
        const added: BattlePlanAction[] = [
          {
            id: nextId('defender'),
            actor: 'defender',
            type: 'switch',
            targetPokemonId: nextDefender,
          },
        ];
        let nextAttacker = state.attackerId;
        if (attackerFainted) {
          nextAttacker = attackerLeft[0].id;
          added.push({
            id: nextId('attacker'),
            actor: 'attacker',
            type: 'switch',
            targetPokemonId: nextAttacker,
          });
        }
        added.push({
          id: nextId('end-turn'),
          actor: 'attacker',
          type: 'end-turn',
          replacement: true,
        });
        expanded.push(advance(state, added, nextAttacker, nextDefender));
        continue;
      }

      const defenderEntry = findEntry(input.defenderRoster, state.defenderId)!;
      const attackers = [
        ...attackerLeft.filter((entry) => entry.id === state.attackerId),
        ...attackerLeft.filter((entry) => entry.id !== state.attackerId),
      ];
      let generated = false;
      for (const entry of attackers) {
        const switching = entry.id !== state.attackerId;
        if (switching) {
          const safeSwitchIns = safeAnswersFor(state.defenderId, state);
          const matchup = matchupAnalyses.get(
            `${entry.id}\u0000${state.defenderId}`,
          );
          const rejectionReason =
            safeSwitchIns.length > 0 && !safeSwitchIns.includes(entry.id)
              ? 'Pruned because a safe answer is available and this switch-in is not one.'
              : safeSwitchIns.length === 0 &&
                  (!matchup || matchup.turnsToKo === null)
                ? 'Pruned because this Pokémon cannot make progress and no safe answer is available.'
                : undefined;
          if (rejectionReason) {
            recordDecision(
              decisionTrace,
              `matchup against ${defenderEntry.label}`,
              `${entry.label} (${entry.id}) (switch)`,
              1_000_000,
              state.hp.get(entry.id) ?? entry.combatant.currentHp,
              'rejected',
              rejectionReason,
            );
            continue;
          }
        }
        let trial = state;
        let rejectionReason: string | undefined;
        let switchResponsePlan: AutoPlanConditionalPlan | undefined;
        if (switching) {
          const incoming: BattlePlanAction[] = [
            {
              id: nextId('attacker'),
              actor: 'attacker',
              type: 'switch',
              targetPokemonId: entry.id,
            },
          ];
          if (attackerFainted) {
            incoming.push({
              id: nextId('end-turn'),
              actor: 'attacker',
              type: 'end-turn',
              replacement: true,
            });
            trial = advance(state, incoming, entry.id, state.defenderId);
          } else {
            const responseMoves = defenderMovesFor(state);
            const responses = responseMoves.length
              ? responseMoves
              : [undefined];
            const conditionalResponses: AutoPlanConditionalPlan['responses'][number][] =
              [];
            const switchBranches = responses.map((hit) => {
              const responseActions = [...incoming];
              if (hit) {
                responseActions.push({
                  id: nextId('defender'),
                  actor: 'defender',
                  type: 'move',
                  move: {
                    ...worstCaseMove(generation, hit, input.safety),
                    isCrit: input.safety === 'crit-safe' || hit.isCrit,
                  },
                });
                const setup = SETUP_MOVES[hit.name];
                if (setup) {
                  const base =
                    state.results.at(-1)?.boosts[defenderEntry.id] ??
                    defenderEntry.combatant.boosts;
                  const boosts = { ...base };
                  for (const [stat, stages] of Object.entries(setup)) {
                    const key = stat as keyof BattleStatBoosts;
                    boosts[key] = Math.max(
                      -6,
                      Math.min(6, (boosts[key] ?? 0) + stages),
                    );
                  }
                  responseActions.push({
                    id: nextId('state'),
                    actor: 'defender',
                    type: 'state',
                    source: 'turn',
                    boosts,
                  });
                }
              }
              responseActions.push({
                id: nextId('end-turn'),
                actor: 'attacker',
                type: 'end-turn',
              });
              const branch = advance(
                state,
                responseActions,
                entry.id,
                state.defenderId,
              );
              const unsafe =
                branch.fainted.has(entry.id) ||
                (strict &&
                  branch.results.some((step) => step.attackerHp.min === 0));
              recordDecision(
                decisionTrace,
                `switch response (${input.safety ?? 'any'})`,
                hit?.name ?? 'no move',
                unsafe ? 1_000_000 : (branch.hp.get(entry.id) ?? 0),
                branch.hp.get(entry.id),
                unsafe ? 'rejected' : 'considered',
                unsafe
                  ? `This switch-in is unsafe against ${hit?.name ?? 'the empty response'}.`
                  : 'This switch response was simulated.',
              );
              conditionalResponses.push({
                opponentMove: hit?.name ?? 'no move',
                actions: responseActions,
              });
              return branch;
            });
            const unsafeBranch = switchBranches.find(
              (branch) =>
                branch.fainted.has(entry.id) ||
                (strict &&
                  branch.results.some((step) => step.attackerHp.min === 0)),
            );
            if (unsafeBranch && strict) {
              trial = unsafeBranch;
              rejectionReason =
                'Rejected because at least one considered opponent response makes this switch unsafe.';
            } else {
              trial = switchBranches.sort(
                (a, b) => (a.hp.get(entry.id) ?? 0) - (b.hp.get(entry.id) ?? 0),
              )[0]!;
              if (
                strict &&
                defenderLeft.length > 1 &&
                !conditionalBattleStatesCompatible(switchBranches)
              ) {
                rejectionReason =
                  'Opponent responses leave different status, boosts, items, or field states, so the remaining roster has no single safe continuation.';
              }
              switchResponsePlan = {
                turn:
                  state.actions.filter((action) => action.type === 'end-turn')
                    .length + 1,
                attackerMove: `Switch to ${entry.label}`,
                responses: conditionalResponses,
              };
            }
          }
          if (!rejectionReason && trial.fainted.has(entry.id)) {
            rejectionReason = 'The switch-in faints before it can attack.';
          } else if (
            !rejectionReason &&
            strict &&
            trial.results.some((step) => step.attackerHp.min === 0)
          ) {
            rejectionReason =
              'Rejected by the strict safety setting because some roll faints the party member.';
          } else if (!rejectionReason && trial.fainted.has(state.defenderId)) {
            rejectionReason =
              'The switch action already defeats the active opponent.';
          }
        }
        if (rejectionReason) {
          recordDecision(
            decisionTrace,
            `matchup against ${defenderEntry.label}`,
            `${entry.label} (${entry.id})${switching ? ' (switch)' : ''}`,
            1_000_000,
            Math.min(
              ...trial.results.map((step) => step.attackerHp.min),
              state.hp.get(entry.id) ?? Number.MAX_SAFE_INTEGER,
            ),
            'rejected',
            rejectionReason,
          );
          continue;
        }

        const attackerSnapshot = snapshot(entry, trial);
        const defenderSnapshot = snapshot(defenderEntry, trial);
        const segments = planSegment(
          {
            generation,
            attacker: attackerSnapshot.combatant,
            defender: defenderSnapshot.combatant,
            field: trial.results.at(-1)?.field ?? input.field,
            attackerRoster: [attackerSnapshot],
            defenderRoster: [defenderSnapshot],
            attackerRosterId: entry.id,
            defenderRosterId: defenderEntry.id,
            attackerMoves: entryMoves(entry),
            defenderMoves: entryMoves(defenderEntry),
            useRunAndBunAi: input.useRunAndBunAi,
            safety: input.safety,
            attackerFirstTurnOut: trial.attackerFirstTurnOut,
            defenderFirstTurnOut: trial.defenderFirstTurnOut,
            initialPartyState:
              trial.actions.length === 0 ? input.initialPartyState : undefined,
            initialHpDistribution: state.hpDistributions,
          },
          [attackerSnapshot.combatant.item],
          decisionTrace,
          beamWidth,
        );
        if (segments.length === 0) {
          recordDecision(
            decisionTrace,
            `matchup against ${defenderEntry.label}`,
            `${entry.label} (${entry.id})${switching ? ' (switch)' : ''}`,
            1_000_000,
            Math.min(
              ...trial.results.map((step) => step.attackerHp.min),
              state.hp.get(entry.id) ?? Number.MAX_SAFE_INTEGER,
            ),
            'rejected',
            'No viable move line was found.',
          );
          continue;
        }

        for (const segment of segments) {
          if (searchNodes >= searchNodeBudget) {
            nodeBudgetReached = true;
            break stateExpansion;
          }
          searchNodes++;
          const candidate: Candidate = {
            ...segment,
            turns: segment.turns + (switching ? 1 : 0),
          };
          if (
            strict &&
            defenderLeft.length > 1 &&
            !conditionalOutcomesCompatible(candidate.conditionalOutcomes ?? [])
          ) {
            recordDecision(
              decisionTrace,
              `matchup against ${defenderEntry.label}`,
              `${entry.label} (${entry.id})${switching ? ' (switch)' : ''}; conditional continuation`,
              1_000_000,
              lowestAttackerHp(candidate.line),
              'rejected',
              'Opponent responses leave different status, boosts, items, or field states, so one continuation cannot safely cover the remaining roster.',
            );
            continue;
          }
          const candidateTrace = recordDecision(
            decisionTrace,
            `matchup against ${defenderEntry.label}`,
            `${entry.label} (${entry.id})${switching ? ' (switch)' : ''}; ${candidate.outcome}`,
            matchupCost(candidate),
            Math.min(
              lowestAttackerHp(candidate.line) ?? Number.MAX_SAFE_INTEGER,
              ...trial.results.map((step) => step.attackerHp.min),
            ),
            'considered',
            'Retained for whole-battle beam ranking.',
          );
          const advancedState = advance(trial, candidate.line.actions);
          const currentConditionalPlan = candidate.conditionalPlan
            ? switchResponsePlan
              ? {
                  ...switchResponsePlan,
                  responses: switchResponsePlan.responses.map((response) => ({
                    ...response,
                    next: candidate.conditionalPlan,
                  })),
                }
              : candidate.conditionalPlan
            : switchResponsePlan;
          const conditionalPlan = currentConditionalPlan
            ? advancedState.conditionalPlan
              ? appendConditionalContinuation(
                  advancedState.conditionalPlan,
                  currentConditionalPlan,
                )
              : currentConditionalPlan
            : advancedState.conditionalPlan;
          const nextState =
            conditionalPlan !== advancedState.conditionalPlan
              ? { ...advancedState, conditionalPlan }
              : advancedState;
          const hpBefore = state.hp.get(state.defenderId);
          const hpAfter = nextState.hp.get(state.defenderId);
          const noProgress =
            candidate.outcome === 'no-ko' &&
            !nextState.fainted.has(state.defenderId) &&
            hpBefore !== undefined &&
            hpAfter !== undefined &&
            hpAfter >= hpBefore;
          nextState.hpDistributions = new Map([
            ...nextState.hpDistributions,
            [entry.id, candidate.hpDistribution],
          ]);
          nextState.faintProbability =
            1 -
            [...nextState.hpDistributions.values()].reduce(
              (survivalProbability, distribution) =>
                survivalProbability * (1 - (distribution.get(0) ?? 0)),
              1,
            );
          if (candidate.outcome !== 'guaranteed-ko') {
            nextState.outcome =
              nextState.outcome === 'no-ko' || candidate.outcome === 'no-ko'
                ? 'no-ko'
                : 'risky-ko';
          }
          if (candidate.outcome === 'no-ko') {
            nextState.notes = [
              ...nextState.notes,
              `${defenderEntry.label} was not knocked out within ${MAX_TURNS} turns; the plan keeps going.`,
            ];
          }
          if (noProgress) {
            nextState.notes = [
              ...nextState.notes,
              'No further progress is possible against this opponent.',
            ];
            nextState.finished = true;
          }
          expanded.push(nextState);
          if (candidateTrace) stateTraces.set(nextState, candidateTrace);
          generated = true;
        }
      }
      if (!generated) {
        expanded.push({
          ...state,
          outcome: 'no-ko',
          notes: [
            ...state.notes,
            strict
              ? 'No risk-free line exists against the next opponent; try a less strict safety setting.'
              : 'No party member can make progress against the next opponent.',
          ],
          finished: true,
        });
      }
    }
    if (nodeBudgetReached && expanded.length === 0) expanded.push(...states);
    const nextStates = retainBestStates(expanded);
    const retainedStates = new Set(nextStates);
    for (const [candidateState, trace] of stateTraces) {
      if (!retainedStates.has(candidateState)) {
        trace.status = 'rejected';
        trace.reason = 'Pruned by the whole-battle beam width.';
      } else if (candidateState === nextStates[0]) {
        trace.status = 'selected';
        trace.reason = 'Best retained whole-battle state so far.';
      } else {
        trace.status = 'considered';
        trace.reason = 'Retained as an alternate whole-battle state.';
      }
    }
    if (
      nextStates.length === states.length &&
      nextStates.every((next, index) => next === states[index])
    ) {
      break;
    }
    states = nextStates;
    if (nodeBudgetReached) break;
    if (
      states.every(
        (state) =>
          state.finished || alive(input.defenderRoster, state).length === 0,
      )
    ) {
      break;
    }
  }

  const state =
    [...states].sort((a, b) => {
      const aWon = alive(input.defenderRoster, a).length === 0;
      const bWon = alive(input.defenderRoster, b).length === 0;
      if (aWon !== bWon) return aWon ? -1 : 1;
      return compareStates(a, b);
    })[0] ??
    ({
      ...initialState(planStart.id),
      outcome: 'no-ko',
      finished: true,
      notes: ['Search found no viable non-dominated continuation.'],
    } satisfies BattleState);
  let outcome = state.outcome;
  if (outcome === 'no-ko' && alive(input.defenderRoster, state).length === 0) {
    outcome = 'risky-ko';
  }
  if (state.actions.some((a) => a.type === 'move' && a.move.skipped)) {
    notes.push('Assumes at least one turn lost to sleep.');
  }
  notes.push(...state.notes);
  if (nodeBudgetReached) {
    notes.push(
      `Search reached its ${searchNodeBudget}-node budget; returning the best plan found so far.`,
    );
  }
  if (bossOpponent) {
    const bossAnswers = answerSets.get(bossOpponent.id) ?? [];
    if (bossAnswers.length === 0) {
      notes.push(
        `No safe answer was found for ${bossOpponent.label} in the matchup matrix.`,
      );
    } else if (bossAnswers.length < input.attackerRoster.length) {
      const answerLabels = bossAnswers
        .map((id) => findEntry(input.attackerRoster, id)?.label)
        .filter((label): label is string => label !== undefined);
      notes.push(
        `${bossOpponent.label} has the fewest safe answers; preserving ${answerLabels.join(', ')} is prioritized.`,
      );
    }
  }
  notes.push(...accuracyNotes(state.actions));
  notes.push(faintProbabilityNote(state.faintProbability));
  const finalLead = findEntry(input.attackerRoster, state.leadId)!;
  const finalLeadNote =
    state.leadId !== start.id ? `Leads with ${finalLead.label}.` : undefined;
  if (finalLeadNote) notes.unshift(finalLeadNote);
  for (const trace of decisionTrace) {
    if (trace.decision === 'lead selection') {
      trace.status =
        trace.option === `${finalLead.label} (${finalLead.id})`
          ? 'selected'
          : 'considered';
      trace.reason =
        trace.status === 'selected'
          ? 'Selected by the whole-battle beam.'
          : 'Kept as a possible lead for whole-battle search.';
    }
  }
  const result: AutoPlanResult = {
    actions: state.actions,
    attackerItem: finalLead.combatant.item,
    outcome,
    turns: state.actions.filter((a) => a.type === 'end-turn').length,
    notes,
    itemChanges: Object.fromEntries(loadout.items),
    startingAttackerId: state.leadId,
    decisionTrace,
    matchupMatrix,
    answerSets: answerSetsOutput,
    bossOpponentId: bossOpponent?.id,
    safetyTierAchieved: input.safety ?? 'any',
    riskSources: getRiskSourcesFromResults(state.results),
    estimatedFaintProbability: state.faintProbability,
    conditionalPlan: state.conditionalPlan,
  };
  fullPlanSearchCosts.set(result, stateCost(state));
  fullPlanItemChoices.set(result, loadout.choices);
  return result;
}
