import { toID } from 'calc-runtime/core/util';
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
import { entryMoves, getCandidateItems, splitMoves } from './autoPlanMoves';
import { searchWithItem } from './autoPlanTactical';
import { recordDecision } from './autoPlanTrace';

import {
  fullPlanItemChoices,
  fullPlanLoadoutBudgetReached,
  fullPlanSearchCosts,
} from './autoPlanResultMetadata';

const MAX_LOADOUT_REPLANS = 12;
const LOADOUT_SHORTLIST_SIZE = 3;

type FullBattleSearch = (
  input: FullAutoPlanInput,
  searchNodeBudget: number,
  loadoutOverride?: ReadonlyMap<string, string | undefined>,
  loadoutChoices?: ItemLoadoutChoices,
) => AutoPlanResult;

export function optimizeFullBattleLoadout(
  input: FullAutoPlanInput,
  searchNodeBudget: number,
  searchFullBattle: FullBattleSearch,
): AutoPlanResult {
  if (input.initialPartyState) {
    return searchFullBattle(input, searchNodeBudget);
  }
  let best = searchFullBattle(input, searchNodeBudget);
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
        const trial = searchFullBattle(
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

/** Ranks a small item shortlist per Pokémon before whole-battle loadout trials. */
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
