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
} from './autoPlanMoves';
import { searchWithItem } from './autoPlanTactical';
import { statusBerryFilter } from './autoPlanStatusItems';
import { lowestTraceHp, recordDecision } from './autoPlanTrace';

import {
  fullPlanItemChoices,
  fullPlanLoadoutBudgetReached,
  fullPlanSearchCosts,
} from './autoPlanResultMetadata';

const MAX_LOADOUT_REPLANS = 12;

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

export function optimizeFullBattleLoadout(
  input: FullAutoPlanInput,
  searchNodeBudget: number,
  searchFullBattle: FullBattleSearch,
  onProgress?: (message: string) => void,
  onSearchCompleted?: () => void,
  replanNodeBudget = searchNodeBudget,
  onCandidate?: (plan: AutoPlanResult) => void,
): AutoPlanResult {
  const { roster, uncertainItems } = input.allowContinuationSetupChanges
    ? continuationLoadout(input)
    : { roster: input.attackerRoster, uncertainItems: new Set<string>() };
  let best = searchFullBattle(
    input,
    searchNodeBudget,
    undefined,
    undefined,
    onProgress,
  );
  onSearchCompleted?.();
  onCandidate?.(best);
  const choices = fullPlanItemChoices.get(best);
  if (!choices?.size) return best;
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
  const visited = new Set<string>();
  const assignmentKey = (items: ReadonlyMap<string, string | undefined>) =>
    JSON.stringify(
      roster.map((entry) => [
        entry.id,
        items.has(entry.id) ? items.get(entry.id) : entry.combatant.item,
      ]),
    );
  const itemPreference = (plan: AutoPlanResult) => {
    const fought = new Set([
      ...(plan.startingAttackerId ? [plan.startingAttackerId] : []),
      ...plan.actions.flatMap((action) =>
        action.type === 'switch' && action.actor === 'attacker'
          ? [action.targetPokemonId]
          : [],
      ),
    ]);
    return roster.reduce((rank, entry) => {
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
  const trace: AutoPlanDecisionTraceEntry[] = [];
  const maxReplans = fullPlanLoadoutReplanLimit(input);
  let replans = 0;
  let budgetReached = false;
  const eligible = roster.filter(
    (entry) =>
      !input.initialPartyState ||
      input.allowContinuationSetupChanges ||
      !entry.combatant.item,
  );
  const initialAssignment = new Map(Object.entries(best.itemChanges));
  const pending = [initialAssignment];
  visited.add(assignmentKey(initialAssignment));
  let selectedTrace: AutoPlanDecisionTraceEntry | undefined;

  const tryAssignment = (
    assignment: ReadonlyMap<string, string | undefined>,
    option: string,
  ) => {
    const key = assignmentKey(assignment);
    if (visited.has(key)) return;
    if (!loadoutHasStock(assignment)) {
      recordDecision(
        trace,
        'whole-battle item allocation',
        option,
        1_000_000_000,
        undefined,
        'rejected',
        'The assignment exceeds shared held-item and bag stock.',
      );
      return;
    }
    if (replans >= maxReplans) {
      budgetReached = true;
      return;
    }
    visited.add(key);
    replans += 1;
    const reportTrial = (stage: string) =>
      onProgress?.(`item trial ${replans} of at most ${maxReplans}, ${stage}`);
    reportTrial('preparing matchups');
    const trial = searchFullBattle(
      input,
      replanNodeBudget,
      assignment,
      choices,
      reportTrial,
    );
    onSearchCompleted?.();
    pending.push(new Map(assignment));
    const improves = compareItemTrials(trial, best) < 0;
    const traceEntry = recordDecision(
      trace,
      'whole-battle item allocation',
      option,
      (trial.estimatedFaintProbability ?? 0) * 1_000_000 + trial.turns,
      lowestTraceHp(trial.decisionTrace),
      improves ? 'selected' : 'rejected',
      improves
        ? 'The whole-battle lexicographic cost improved.'
        : 'Retained for further item combinations; the current plan did not improve.',
    );
    if (improves) {
      if (selectedTrace) {
        selectedTrace.status = 'rejected';
        selectedTrace.reason =
          'Superseded by a better whole-battle item assignment.';
      }
      best = trial;
      selectedTrace = traceEntry;
      onCandidate?.(best);
    }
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
      tryAssignment(trialAssignment, `${entry.label}: ${item ?? 'no item'}`);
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
    if (added > 1) tryAssignment(assignment, `Shared ${item} loadout`);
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
