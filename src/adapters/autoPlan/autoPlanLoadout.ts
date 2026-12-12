import { Generations } from 'calc-runtime/core/data/index';
import { toID } from 'calc-runtime/core/util';
import { buildBattlePlanResults } from '../battlePlan';
import type { BattlePlanRosterEntry } from 'domain/battlePlan';
import type {
  AutoPlanDecisionTraceEntry,
  AutoPlanResult,
  AvailableItem,
  FullAutoPlanInput,
} from './autoPlan.types';
import {
  addCosts,
  candidateCost,
  compareCosts,
  lowestAttackerHp,
  matchupCost,
  type CandidateCost,
  type ItemLoadoutChoices,
} from './autoPlanCandidates';
import {
  entryMoves,
  getCandidateItems,
  moveTypeBoostItems,
  splitMoves,
  typeBoostItemType,
} from './autoPlanMoves';
import { searchWithItem } from './autoPlanTactical';
import { statusBerryFilter } from './autoPlanStatusItems';
import { lowestTraceHp, recordDecision } from './autoPlanTrace';

import {
  fullPlanItemChoices,
  fullPlanLoadoutBudgetReached,
  fullPlanSearchNodes,
  fullPlanSearchCosts,
} from './autoPlanResultMetadata';

const MAX_LOADOUT_REPLANS = 12;
const DYNAMIC_MOVE_TYPES = new Set([
  'aurawheel',
  'electrify',
  'hiddenpower',
  'iondeluge',
  'ivycudgel',
  'judgment',
  'multiattack',
  'naturepower',
  'naturalgift',
  'ragingbull',
  'revelationdance',
  'terastarstorm',
  'techoblast',
  'technoblast',
  'terablast',
  'terrainpulse',
  'weatherball',
]);
const ITEM_SENSITIVE_MOVES = new Set([
  'acrobatics',
  'bestow',
  'bugbite',
  'corrosivegas',
  'covet',
  'embargo',
  'fling',
  'incinerate',
  'knockoff',
  'magicroom',
  'poltergeist',
  'pluck',
  'recycle',
  'switcheroo',
  'teatime',
  'thief',
  'trick',
]);

type ItemBenefit = readonly [
  completedMatchups: number,
  reducedFaintRisk: number,
  savedTurns: number,
  retainedHp: number,
];

const itemBenefits = new WeakMap<
  ItemLoadoutChoices,
  ReadonlyMap<string, ReadonlyMap<string, ItemBenefit>>
>();
const NO_ITEM_BENEFIT: ItemBenefit = [0, 0, 0, 0];

function typeBoostTrials(input: FullAutoPlanInput): {
  entry: BattlePlanRosterEntry;
  item: string;
}[] {
  const available = input.availableItems
    ? new Set([
        ...input.availableItems
          .filter((item) => item.quantity > 0)
          .map((item) => toID(item.name)),
        ...input.attackerRoster.flatMap((entry) =>
          entry.combatant.item ? [toID(entry.combatant.item)] : [],
        ),
      ])
    : undefined;
  return input.attackerRoster.flatMap((entry) => {
    if (
      input.initialPartyState &&
      !input.allowContinuationSetupChanges &&
      entry.combatant.item
    )
      return [];
    return moveTypeBoostItems(
      input.generation,
      entryMoves(entry).map((move) => move.name),
    )
      .filter(
        (item) =>
          (!available || available.has(toID(item))) &&
          toID(item) !== toID(entry.combatant.item ?? ''),
      )
      .map((item) => ({ entry, item }));
  });
}

function continuationLoadout(input: FullAutoPlanInput): {
  roster: readonly BattlePlanRosterEntry[];
  uncertainItems: ReadonlySet<string>;
} {
  const unchanged = {
    roster: input.attackerRoster,
    uncertainItems: new Set<string>(),
  };
  if (!input.continuationActions?.length) return unchanged;
  const attacker = input.attackerRoster.find(
    (entry) => entry.id === input.attackerRosterId,
  );
  const defender = input.defenderRoster.find(
    (entry) => entry.id === input.defenderRosterId,
  );
  if (!attacker || !defender) return unchanged;
  const results = buildBattlePlanResults({
    ...input,
    attacker: attacker.combatant,
    defender: defender.combatant,
    actions: input.continuationActions,
  });
  const error = results.find((result) => result.error)?.error;
  if (error) throw new Error(`Cannot continue the battle: ${error}`);
  const last = results.at(-1);
  return {
    roster: input.attackerRoster.map((entry) => ({
      ...entry,
      combatant: {
        ...entry.combatant,
        item:
          last?.items[entry.id] === 'consumed'
            ? undefined
            : last?.heldItems[entry.id],
      },
    })),
    uncertainItems: new Set(
      input.attackerRoster
        .filter((entry) => last?.items[entry.id] === 'maybe-consumed')
        .map((entry) => entry.id),
    ),
  };
}

export function continuationLoadoutRoster(
  input: FullAutoPlanInput,
): readonly BattlePlanRosterEntry[] {
  return continuationLoadout(input).roster;
}

export function fullPlanLoadoutReplanLimit(input: FullAutoPlanInput): number {
  if (
    input.continuationActions !== undefined &&
    !input.allowContinuationSetupChanges
  )
    return 0;
  return (
    Math.min(
      MAX_LOADOUT_REPLANS,
      Math.max(4, input.attackerRoster.length * 2),
    ) + typeBoostTrials(input).length
  );
}

type FullBattleSearch = (
  input: FullAutoPlanInput,
  searchNodeBudget: number,
  loadoutOverride?: ReadonlyMap<string, string | undefined>,
  loadoutChoices?: ItemLoadoutChoices,
  onProgress?: (message: string) => void,
) => AutoPlanResult;

export type OrderedFullBattleTrialRunner = (
  trials: readonly FullBattleLoadoutTrial[],
  input: FullAutoPlanInput,
  searchNodeBudget: number,
  choices: ItemLoadoutChoices,
  estimatedTrialDurationMs: number,
  evaluateTrial: (trial: FullBattleLoadoutTrial) => AutoPlanResult,
  onStarted: (trial: FullBattleLoadoutTrial) => void,
  onOrderedResult: (
    trial: FullBattleLoadoutTrial,
    result: AutoPlanResult,
  ) => void,
  onFallback?: (reason: string) => void,
) => Promise<string | undefined>;

export function optimizeFullBattleLoadout(
  input: FullAutoPlanInput,
  searchNodeBudget: number,
  searchFullBattle: FullBattleSearch,
  onProgress?: (message: string) => void,
  onSearchCompleted?: () => void,
  replanNodeBudget = searchNodeBudget,
  onCandidate?: (plan: AutoPlanResult) => void,
): AutoPlanResult {
  const best = searchFullBattle(
    input,
    searchNodeBudget,
    undefined,
    undefined,
    onProgress,
  );
  onSearchCompleted?.();
  onCandidate?.(best);
  const search = prepareFullBattleLoadout(input, best);
  if (!search.choices.size) return best;
  const reducer = createFullBattleLoadoutReducer(search, {
    onSearchCompleted,
    onCandidate,
  });
  for (const operation of search.operations) {
    if (operation.type === 'rejected') {
      reducer.apply(operation);
      continue;
    }
    const reportTrial = (stage: string) =>
      onProgress?.(
        `item trial ${operation.sequence} of at most ${search.maxReplans}, ${stage}`,
      );
    reportTrial('preparing matchups');
    const trial = searchFullBattle(
      input,
      replanNodeBudget,
      operation.assignment,
      search.choices,
      reportTrial,
    );
    reducer.apply(operation, trial);
  }
  return reducer.finish();
}

export async function optimizeFullBattleLoadoutParallel(
  input: FullAutoPlanInput,
  searchNodeBudget: number,
  searchFullBattle: FullBattleSearch,
  runTrials: OrderedFullBattleTrialRunner,
  onProgress?: (message: string) => void,
  onSearchCompleted?: () => void,
  replanNodeBudget = searchNodeBudget,
  onCandidate?: (plan: AutoPlanResult) => void,
  onFallback?: (reason: string) => void,
): Promise<AutoPlanResult> {
  const baseline = searchFullBattle(
    input,
    searchNodeBudget,
    undefined,
    undefined,
    onProgress,
  );
  onSearchCompleted?.();
  onCandidate?.(baseline);
  const prepared = prepareFullBattleLoadout(input, baseline);
  const trials = prepared.operations.filter(
    (operation): operation is FullBattleLoadoutTrial =>
      operation.type === 'trial',
  );
  if (!prepared.choices.size) return baseline;
  if (!trials.length) {
    const reducer = createFullBattleLoadoutReducer(prepared);
    for (const operation of prepared.operations) reducer.apply(operation);
    return reducer.finish();
  }
  const reducer = createFullBattleLoadoutReducer(prepared, {
    onSearchCompleted,
    onCandidate,
  });
  let operationIndex = 0;
  const processRejectionsBefore = (trial: FullBattleLoadoutTrial) => {
    while (
      prepared.operations[operationIndex] &&
      prepared.operations[operationIndex].type === 'rejected'
    ) {
      reducer.apply(prepared.operations[operationIndex++]);
    }
    if (prepared.operations[operationIndex] !== trial)
      throw new Error(
        'Loadout trial results must be reduced in enumeration order.',
      );
  };
  const evaluateTrial = (trial: FullBattleLoadoutTrial) => {
    const reportTrial = (stage: string) =>
      onProgress?.(
        `item trial ${trial.sequence} of at most ${prepared.maxReplans}, ${stage}`,
      );
    return searchFullBattle(
      input,
      replanNodeBudget,
      trial.assignment,
      prepared.choices,
      reportTrial,
    );
  };
  const firstTrial = trials[0]!;
  processRejectionsBefore(firstTrial);
  onProgress?.(
    `item trial ${firstTrial.sequence} of at most ${prepared.maxReplans}, preparing matchups`,
  );
  const firstTrialStartedAt = globalThis.performance?.now();
  reducer.apply(firstTrial, evaluateTrial(firstTrial));
  operationIndex++;
  const remainingTrials = trials.slice(1);
  if (!remainingTrials.length) {
    while (operationIndex < prepared.operations.length) {
      const operation = prepared.operations[operationIndex++];
      if (operation.type !== 'rejected')
        throw new Error('A loadout trial result was not received.');
      reducer.apply(operation);
    }
    return reducer.finish();
  }
  const estimatedTrialDurationMs =
    firstTrialStartedAt === undefined
      ? 0
      : Math.max(
          0,
          (globalThis.performance?.now() ?? firstTrialStartedAt) -
            firstTrialStartedAt,
        );
  let fallbackReported = false;
  const reportFallback = (reason: string) => {
    fallbackReported = true;
    onProgress?.(
      `Parallel item trials not used; selecting serial search: ${reason}`,
    );
    onFallback?.(reason);
  };
  const fallback = await runTrials(
    remainingTrials,
    input,
    replanNodeBudget,
    prepared.choices,
    estimatedTrialDurationMs,
    evaluateTrial,
    (trial) =>
      onProgress?.(
        `item trial ${trial.sequence} of at most ${prepared.maxReplans}, preparing matchups`,
      ),
    (trial, result) => {
      processRejectionsBefore(trial);
      reducer.apply(trial, result);
      operationIndex++;
    },
    reportFallback,
  );
  while (operationIndex < prepared.operations.length) {
    const operation = prepared.operations[operationIndex++];
    if (operation.type !== 'rejected')
      throw new Error('A loadout trial result was not received.');
    reducer.apply(operation);
  }
  if (fallback && !fallbackReported) reportFallback(fallback);
  return reducer.finish();
}

export interface FullBattleLoadoutTrial {
  type: 'trial';
  sequence: number;
  assignment: ReadonlyMap<string, string | undefined>;
  option: string;
  screeningProposal?: string;
}

export interface FullBattleLoadoutRejection {
  type: 'rejected';
  option: string;
}

export type FullBattleLoadoutOperation =
  FullBattleLoadoutTrial | FullBattleLoadoutRejection;

export interface PreparedFullBattleLoadout {
  roster: readonly BattlePlanRosterEntry[];
  choices: ItemLoadoutChoices;
  operations: readonly FullBattleLoadoutOperation[];
  maxReplans: number;
  budgetReached: boolean;
  state: {
    baseline: AutoPlanResult;
    best: AutoPlanResult;
    searchedNodes: number;
    trace: AutoPlanDecisionTraceEntry[];
    selectedTrace?: AutoPlanDecisionTraceEntry;
  };
}

export function prepareFullBattleLoadout(
  input: FullAutoPlanInput,
  baseline: AutoPlanResult,
): PreparedFullBattleLoadout {
  const { roster, uncertainItems } = input.allowContinuationSetupChanges
    ? continuationLoadout(input)
    : { roster: input.attackerRoster, uncertainItems: new Set<string>() };
  const choices = fullPlanItemChoices.get(baseline);
  const operations: FullBattleLoadoutOperation[] = [];
  const state = {
    baseline,
    best: baseline,
    searchedNodes: fullPlanSearchNodes.get(baseline) ?? 0,
    trace: [] as AutoPlanDecisionTraceEntry[],
    selectedTrace: undefined as AutoPlanDecisionTraceEntry | undefined,
  };
  const maxReplans = fullPlanLoadoutReplanLimit(input);
  if (!choices?.size) {
    return {
      roster,
      choices: choices ?? new Map(),
      operations,
      maxReplans,
      budgetReached: false,
      state,
    };
  }
  const benefits = itemBenefits.get(choices);
  const benefitOf = (entry: BattlePlanRosterEntry, item: string | undefined) =>
    benefits?.get(entry.id)?.get(toID(item ?? '')) ?? NO_ITEM_BENEFIT;
  const benefitChange = (
    entry: BattlePlanRosterEntry,
    item: string | undefined,
    current: string | undefined,
  ): ItemBenefit => {
    const next = benefitOf(entry, item);
    const previous = benefitOf(entry, current);
    return [
      next[0] - previous[0],
      next[1] - previous[1],
      next[2] - previous[2],
      next[3] - previous[3],
    ];
  };
  const compareItemBenefits = (
    a: { entry: BattlePlanRosterEntry; item: string | undefined },
    b: { entry: BattlePlanRosterEntry; item: string | undefined },
  ) => compareCosts(benefitOf(b.entry, b.item), benefitOf(a.entry, a.item));
  const assignmentKey = (items: ReadonlyMap<string, string | undefined>) =>
    JSON.stringify(
      roster.map((entry) => [
        entry.id,
        items.has(entry.id) ? items.get(entry.id) : entry.combatant.item,
      ]),
    );
  const loadoutHasStock = (items: ReadonlyMap<string, string | undefined>) => {
    if (!input.availableItems) return true;
    const stock = new Map<string, number>();
    for (const item of input.availableItems) {
      const id = toID(item.name);
      stock.set(id, (stock.get(id) ?? 0) + item.quantity);
    }
    for (const entry of roster) {
      if (!entry.combatant.item || uncertainItems.has(entry.id)) continue;
      const id = toID(entry.combatant.item);
      stock.set(id, (stock.get(id) ?? 0) + 1);
    }
    const selected = new Map<string, number>();
    for (const entry of roster) {
      if (uncertainItems.has(entry.id) && !items.has(entry.id)) continue;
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
  const visited = new Set<string>();
  const initialAssignment = new Map(Object.entries(baseline.itemChanges));
  const initialKey = assignmentKey(initialAssignment);
  const pending = [initialAssignment];
  visited.add(initialKey);
  let replans = 0;
  let budgetReached = false;
  const eligible = roster.filter(
    (entry) =>
      !input.initialPartyState ||
      input.allowContinuationSetupChanges ||
      !entry.combatant.item,
  );
  const tryAssignment = (
    assignment: ReadonlyMap<string, string | undefined>,
    option: string,
    parent: ReadonlyMap<string, string | undefined>,
  ) => {
    const key = assignmentKey(assignment);
    if (visited.has(key)) return;
    if (!loadoutHasStock(assignment)) {
      operations.push({ type: 'rejected', option });
      return;
    }
    if (replans >= maxReplans) {
      budgetReached = true;
      return;
    }
    visited.add(key);
    replans += 1;
    const screeningProposal =
      input.shadowLoadoutScreening && assignmentKey(parent) === initialKey
        ? describeNoOpLoadoutChange(
            input,
            roster,
            initialAssignment,
            assignment,
          )
        : undefined;
    operations.push({
      type: 'trial',
      sequence: replans,
      assignment: new Map(assignment),
      option,
      screeningProposal,
    });
    pending.push(new Map(assignment));
  };
  const sharedItems = new Set(
    eligible.flatMap((entry) =>
      (choices.get(entry.id) ?? []).filter(
        (item): item is string => item !== undefined,
      ),
    ),
  );
  const tryItem = (
    assignment: ReadonlyMap<string, string | undefined>,
    entry: BattlePlanRosterEntry,
    item: string | undefined,
    firstAvailableOnly = false,
  ) => {
    const direct = nextAssignment(assignment, entry, item);
    const candidates = [direct];
    if (item && !loadoutHasStock(direct)) {
      for (const donor of eligible) {
        if (donor.id === entry.id) continue;
        const held = assignment.has(donor.id)
          ? assignment.get(donor.id)
          : donor.combatant.item;
        if (toID(held ?? '') !== toID(item)) continue;
        candidates.push(nextAssignment(direct, donor, undefined));
      }
    }
    for (const trialAssignment of candidates) {
      if (
        firstAvailableOnly &&
        (!loadoutHasStock(trialAssignment) ||
          visited.has(assignmentKey(trialAssignment)))
      )
        continue;
      tryAssignment(
        trialAssignment,
        `${entry.label}: ${item ?? 'no item'}`,
        assignment,
      );
      if (budgetReached || firstAvailableOnly) break;
    }
  };
  for (const { entry, item } of typeBoostTrials(input).sort(
    compareItemBenefits,
  )) {
    if (choices.get(entry.id)?.includes(item))
      tryItem(initialAssignment, entry, item, true);
    if (budgetReached) break;
  }
  const healingItems = new Set(['oranberry', 'sitrusberry', 'leftovers']);
  const orderedSharedItems = [...sharedItems].sort(
    (a, b) =>
      Number(healingItems.has(toID(b))) - Number(healingItems.has(toID(a))),
  );
  const sharedTrialLimit = Math.floor(
    (maxReplans - typeBoostTrials(input).length) / 2,
  );
  const replansBeforeShared = replans;
  for (const item of orderedSharedItems) {
    if (replans - replansBeforeShared >= sharedTrialLimit) break;
    let assignment = new Map(initialAssignment);
    let added = 0;
    for (const entry of eligible) {
      const current = assignment.has(entry.id)
        ? assignment.get(entry.id)
        : entry.combatant.item;
      if (current || !choices.get(entry.id)?.includes(item)) continue;
      const next = nextAssignment(assignment, entry, item);
      if (!loadoutHasStock(next)) continue;
      assignment = next;
      added++;
    }
    if (added > 1)
      tryAssignment(assignment, `Shared ${item} loadout`, initialAssignment);
    if (budgetReached) break;
  }
  while (pending.length && !budgetReached) {
    const assignment = pending.shift()!;
    const alternatives = eligible.map((entry) => ({
      entry,
      items: (choices.get(entry.id) ?? []).filter((item) => {
        const current = assignment.has(entry.id)
          ? assignment.get(entry.id)
          : entry.combatant.item;
        return toID(item ?? '') !== toID(current ?? '');
      }),
    }));
    const maxAlternatives = Math.max(
      0,
      ...alternatives.map((a) => a.items.length),
    );
    for (let index = 0; index < maxAlternatives && !budgetReached; index++) {
      const round = alternatives
        .filter(({ items }) => index < items.length)
        .map(({ entry, items }) => ({
          entry,
          item: items[index],
          benefit: benefitChange(
            entry,
            items[index],
            assignment.has(entry.id)
              ? assignment.get(entry.id)
              : entry.combatant.item,
          ),
        }))
        .sort((a, b) => compareCosts(b.benefit, a.benefit));
      for (const { entry, item } of round) {
        tryItem(assignment, entry, item);
        if (budgetReached) break;
      }
    }
  }
  return {
    roster,
    choices,
    operations,
    maxReplans,
    budgetReached,
    state,
  };
}

export function createFullBattleLoadoutReducer(
  prepared: PreparedFullBattleLoadout,
  callbacks: {
    onSearchCompleted?: () => void;
    onCandidate?: (plan: AutoPlanResult) => void;
  } = {},
) {
  const { state, choices, maxReplans } = prepared;
  const itemPreference = (plan: AutoPlanResult) => {
    const fought = new Set([
      ...(plan.startingAttackerId ? [plan.startingAttackerId] : []),
      ...plan.actions.flatMap((action) =>
        action.type === 'switch' && action.actor === 'attacker'
          ? [action.targetPokemonId]
          : [],
      ),
    ]);
    return prepared.roster.reduce((rank, entry) => {
      if (!fought.has(entry.id)) return rank;
      const item = Object.hasOwn(plan.itemChanges, entry.id)
        ? plan.itemChanges[entry.id]
        : entry.combatant.item;
      const itemRank = choices
        .get(entry.id)
        ?.findIndex((candidate) => candidate === item);
      return rank + (itemRank === undefined || itemRank < 0 ? 10 : itemRank);
    }, 0);
  };
  const compareItemTrials = (a: AutoPlanResult, b: AutoPlanResult) => {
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
      const objectiveOrder = compareCosts(aCost, bCost);
      if (objectiveOrder !== 0) return objectiveOrder;
    }
    const itemOrder = itemPreference(a) - itemPreference(b);
    return itemOrder || a.turns - b.turns;
  };
  return {
    apply(operation: FullBattleLoadoutOperation, trial?: AutoPlanResult) {
      if (operation.type === 'rejected') {
        recordDecision(
          state.trace,
          'whole-battle item allocation',
          operation.option,
          1_000_000_000,
          undefined,
          'rejected',
          'The assignment exceeds shared held-item and bag stock.',
        );
        return;
      }
      if (!trial) throw new Error('A loadout trial result is required.');
      callbacks.onSearchCompleted?.();
      state.searchedNodes += fullPlanSearchNodes.get(trial) ?? 0;
      if (operation.screeningProposal) {
        const objectiveChanged = compareItemTrials(trial, state.baseline) !== 0;
        const behaviorChanged =
          planBehaviorSignature(trial) !==
          planBehaviorSignature(state.baseline);
        const loadoutChanged =
          JSON.stringify([trial.attackerItem, trial.itemChanges]) !==
          JSON.stringify([
            state.baseline.attackerItem,
            state.baseline.itemChanges,
          ]);
        const objectiveDifferences = [
          JSON.stringify(fullPlanSearchCosts.get(trial)) !==
          JSON.stringify(fullPlanSearchCosts.get(state.baseline))
            ? 'whole-battle cost'
            : undefined,
          itemPreference(trial) !== itemPreference(state.baseline)
            ? 'item preference'
            : undefined,
          trial.turns !== state.baseline.turns ? 'turn count' : undefined,
          trial.outcome !== state.baseline.outcome ||
          JSON.stringify(trial.remainingOpponentIds) !==
            JSON.stringify(state.baseline.remainingOpponentIds)
            ? 'completion or remaining opponents'
            : undefined,
        ].filter(
          (difference): difference is string => difference !== undefined,
        );
        recordDecision(
          state.trace,
          'whole-battle item screening',
          operation.option,
          (trial.estimatedFaintProbability ?? 0) * 1_000_000 + trial.turns,
          lowestTraceHp(trial.decisionTrace),
          'considered',
          `Shadow proposal: ${operation.screeningProposal}. Representative: baseline loadout. The trial still ran; its full-search objective ${objectiveChanged ? `changed (${objectiveDifferences.join(', ') || 'tie-break'})` : 'matched'} the representative, battle behavior ${behaviorChanged ? 'changed' : 'matched'}, and item allocation ${loadoutChanged ? 'changed' : 'matched'}.`,
        );
      }
      const improves = compareItemTrials(trial, state.best) < 0;
      const traceEntry = recordDecision(
        state.trace,
        'whole-battle item allocation',
        operation.option,
        (trial.estimatedFaintProbability ?? 0) * 1_000_000 + trial.turns,
        lowestTraceHp(trial.decisionTrace),
        improves ? 'selected' : 'rejected',
        improves
          ? 'The whole-battle lexicographic cost improved.'
          : 'Retained for further item combinations; the current plan did not improve.',
      );
      if (improves) {
        if (state.selectedTrace) {
          state.selectedTrace.status = 'rejected';
          state.selectedTrace.reason =
            'Superseded by a better whole-battle item assignment.';
        }
        state.best = trial;
        state.selectedTrace = traceEntry;
        callbacks.onCandidate?.(state.best);
      }
    },
    finish(): AutoPlanResult {
      const result: AutoPlanResult = {
        ...state.best,
        decisionTrace: [...(state.best.decisionTrace ?? []), ...state.trace],
      };
      const cost = fullPlanSearchCosts.get(state.best);
      if (cost) fullPlanSearchCosts.set(result, cost);
      fullPlanSearchNodes.set(result, state.searchedNodes);
      fullPlanItemChoices.set(
        result,
        fullPlanItemChoices.get(state.best) ?? choices,
      );
      if (prepared.budgetReached)
        fullPlanLoadoutBudgetReached.set(result, maxReplans);
      return result;
    },
  };
}

function planBehaviorSignature(plan: AutoPlanResult): string {
  return JSON.stringify(
    {
      outcome: plan.outcome,
      turns: plan.turns,
      actions: plan.actions.filter(
        (action) => action.type !== 'state' || !('itemChanges' in action),
      ),
      startingAttackerId: plan.startingAttackerId,
      safetyTierAchieved: plan.safetyTierAchieved,
      remainingOpponentIds: plan.remainingOpponentIds,
      riskSources: plan.riskSources,
      estimatedFaintProbability: plan.estimatedFaintProbability,
      lowestSimulatedHp: lowestTraceHp(plan.decisionTrace),
      conditionalPlan: plan.conditionalPlan,
    },
    (key, value: unknown) => (key === 'id' ? undefined : value),
  );
}

function describeNoOpLoadoutChange(
  input: FullAutoPlanInput,
  roster: readonly BattlePlanRosterEntry[],
  representative: ReadonlyMap<string, string | undefined>,
  candidate: ReadonlyMap<string, string | undefined>,
): string | undefined {
  if (
    input.initialPartyState ||
    input.continuationActions !== undefined ||
    input.allowContinuationSetupChanges ||
    input.useRunAndBunAi ||
    input.futureDefenderRoster?.length
  )
    return undefined;
  if (!hasNeutralField(input.field, input.generation)) return undefined;

  const itemOn = (
    assignment: ReadonlyMap<string, string | undefined>,
    entry: BattlePlanRosterEntry,
  ) =>
    assignment.has(entry.id) ? assignment.get(entry.id) : entry.combatant.item;
  const changes = roster.flatMap((entry) => {
    const before = itemOn(representative, entry);
    const after = itemOn(candidate, entry);
    return before === after ? [] : [{ entry, before, after }];
  });
  if (changes.length !== 1) return undefined;
  const change = changes[0]!;
  if (change.before !== undefined || !change.after) return undefined;
  const boostedType = typeBoostItemType(change.after);
  if (!boostedType) return undefined;
  const generationData = Generations.get(input.generation);
  if (!generationData.items.get(toID(change.after))) return undefined;

  const relevantEntries = [...input.attackerRoster, ...input.defenderRoster];
  if (
    relevantEntries.some(
      (entry) =>
        entry.combatant.ability?.trim() ||
        entry.combatant.isTerastallized ||
        entry.combatant.teratype,
    )
  )
    return undefined;
  for (const entry of relevantEntries) {
    for (const move of entryMoves(entry)) {
      const moveId = toID(move.name);
      const data = generationData.moves.get(moveId);
      if (
        !data ||
        DYNAMIC_MOVE_TYPES.has(moveId) ||
        ITEM_SENSITIVE_MOVES.has(moveId) ||
        moveId.startsWith('hiddenpower')
      )
        return undefined;
      if (
        entry.id === change.entry.id &&
        data.category !== 'Status' &&
        data.type === boostedType
      )
        return undefined;
    }
  }
  return `adding ${change.after} to ${change.entry.label} cannot boost any entered static move type in the current rosters`;
}

function hasNeutralField(
  field: FullAutoPlanInput['field'],
  expectedGeneration: FullAutoPlanInput['generation'],
): boolean {
  const {
    generation: fieldGeneration,
    gameType,
    moveBasePowers,
    weather,
    terrain,
    attackerSide,
    defenderSide,
    ...fieldFlags
  } = field;
  const isNeutralSide = (side: typeof attackerSide) =>
    Object.values(side).every(
      (value) => value === false || value === 0 || value === undefined,
    );
  return (
    fieldGeneration === expectedGeneration &&
    gameType === 'Singles' &&
    !moveBasePowers &&
    weather === undefined &&
    terrain === undefined &&
    Object.values(fieldFlags).every((value) => value === false) &&
    isNeutralSide(attackerSide) &&
    isNeutralSide(defenderSide)
  );
}

/** Ranks item choices per Pokémon before whole-battle loadout trials. */
export function rankLoadoutItemChoices(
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
  const keepItem = statusBerryFilter(input);
  const choices = new Map<string, readonly (string | undefined)[]>();
  const benefits = new Map<string, ReadonlyMap<string, ItemBenefit>>();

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
    ].filter((item) => keepItem(entry, item));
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
        compareCosts(a.cost.slice(0, -1), b.cost.slice(0, -1)) ||
        Number(b.item === entry.combatant.item) -
          Number(a.item === entry.combatant.item) ||
        a.cost[6] - b.cost[6],
    );
    choices.set(
      entry.id,
      rankedCosts.map(({ item }) => item),
    );
    const currentCost = costs.find(
      ({ item }) => item === entry.combatant.item,
    )?.cost;
    if (currentCost) {
      benefits.set(
        entry.id,
        new Map(
          costs.map(({ item, cost }) => [
            toID(item ?? ''),
            [
              currentCost[0] - cost[0],
              currentCost[1] - cost[1],
              currentCost[5] - cost[5],
              currentCost[4] - cost[4],
            ] satisfies ItemBenefit,
          ]),
        ),
      );
    }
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
  itemBenefits.set(choices, benefits);
  return choices;
}
