import type {
  BattlePlanAction,
  BattlePlanRosterEntry,
} from 'domain/battlePlan';
import { buildBattlePlanResults } from '../battlePlan';
import { chooseAiSwitchIn } from '../runAndBunAi';
import type {
  AutoPlanConditionalPlan,
  AutoPlanDecisionTraceEntry,
  AutoPlanOutcome,
  AutoPlanResult,
  FullAutoPlanInput,
} from './autoPlan.types';
import { nextId } from './autoPlanActions';
import {
  createBattleStateRetainer,
  createBattleStateScorer,
} from './autoPlanBeam';
import {
  MAX_TURNS,
  candidateCost,
  compareCosts,
  lowestAttackerHp,
  matchupCost,
  type BattleCost,
  type Candidate,
  type CandidateCost,
  type ItemLoadoutChoices,
} from './autoPlanCandidates';
import {
  appendConditionalActions,
  appendConditionalContinuation,
  attachConditionalContinuations,
  conditionalBattleStatesCompatible,
  conditionalOutcomesCompatible,
} from './autoPlanConditional';
import { activeLineFollower } from './autoPlanFollow';
import {
  estimateLineFaintProbability,
  hpDistributionFromRange,
} from './autoPlanHp';
import {
  continuationLoadoutRoster,
  rankLoadoutItemChoices,
} from './autoPlanLoadout';
import {
  analyzeMatchups,
  counterQualityFor,
  safeAnswersFor,
} from './autoPlanMatchups';
import { CHOICE_ITEMS, entryMoves } from './autoPlanMoves';
import {
  predictNextDefender,
  stateResponses,
  switchResponseActions,
} from './autoPlanResponses';
import {
  buildFullAutoPlanNotes,
  getRiskSourcesFromResults,
} from './autoPlanNotes';
import {
  fullPlanItemChoices,
  fullPlanSearchCosts,
} from './autoPlanResultMetadata';
import {
  advanceBattleState,
  aliveBattleRoster,
  withoutUntouchedPartyState,
  createInitialBattleState,
  continueBattleState,
  snapshotBattleRosterEntry,
  usedBattlePartyIds,
  MAX_PARTY_SIZE,
  type BattleState,
} from './autoPlanState';
import { planSegment } from './autoPlanTactical';
import { recordDecision } from './autoPlanTrace';
import { resolveFullPlanSearchBudget } from './autoPlanSettings';

interface FullPlanSearchBudget {
  remaining: number;
}

interface FullPlanResultContext {
  input: FullAutoPlanInput;
  state: BattleState;
  finalLead: BattlePlanRosterEntry;
  outcome: AutoPlanOutcome;
  notes: string[];
  decisionTrace: AutoPlanDecisionTraceEntry[];
  matchupMatrix: NonNullable<AutoPlanResult['matchupMatrix']>;
  answerSets: NonNullable<AutoPlanResult['answerSets']>;
  bossOpponent?: BattlePlanRosterEntry;
  loadout: {
    items: ReadonlyMap<string, string | undefined>;
    choices: ItemLoadoutChoices;
  };
  searchCost: BattleCost;
}

function finalizeFullAutoPlan({
  input,
  state,
  finalLead,
  outcome,
  notes,
  decisionTrace,
  matchupMatrix,
  answerSets,
  bossOpponent,
  loadout,
  searchCost,
}: FullPlanResultContext): AutoPlanResult {
  const result: AutoPlanResult = {
    actions: state.actions,
    attackerItem: finalLead.combatant.item,
    outcome,
    turns: state.actions.filter((action) => action.type === 'end-turn').length,
    notes,
    itemChanges: Object.fromEntries(loadout.items),
    startingAttackerId: state.leadId,
    decisionTrace,
    matchupMatrix,
    answerSets,
    bossOpponentId: bossOpponent?.id,
    safetyTierAchieved:
      outcome === 'no-ko' ? undefined : (input.safety ?? 'any'),
    remainingOpponentIds: aliveBattleRoster(input.defenderRoster, state).map(
      (entry) => entry.id,
    ),
    riskSources: getRiskSourcesFromResults(state.results),
    estimatedFaintProbability: state.faintProbability,
    conditionalPlan: state.conditionalPlan,
  };
  fullPlanSearchCosts.set(result, searchCost);
  fullPlanItemChoices.set(result, loadout.choices);
  return result;
}

export function buildFullAutoPlanAtSafety(
  input: FullAutoPlanInput,
  searchNodeBudget = resolveFullPlanSearchBudget(input.searchNodeBudget),
  loadoutOverride?: ReadonlyMap<string, string | undefined>,
  loadoutChoices?: ItemLoadoutChoices,
  onProgress?: (message: string) => void,
  sharedBudget?: FullPlanSearchBudget,
): AutoPlanResult {
  const limit = Number.isFinite(input.counterCandidateLimit)
    ? Math.max(1, Math.min(10, Math.floor(input.counterCandidateLimit!)))
    : 3;
  const budget = sharedBudget ?? { remaining: searchNodeBudget };
  if (input.attackerRoster.length <= limit || budget.remaining < 2) {
    return searchFullBattleAtSafety(
      input,
      searchNodeBudget,
      loadoutOverride,
      loadoutChoices,
      onProgress,
      budget,
      false,
      limit,
    );
  }

  const initialBudget = Math.floor(budget.remaining / 2);
  const shortlistBudget = { remaining: initialBudget };
  onProgress?.(`Searching ${limit} counter candidates per opponent`);
  const shortlisted = searchFullBattleAtSafety(
    input,
    initialBudget,
    loadoutOverride,
    loadoutChoices,
    onProgress,
    shortlistBudget,
    true,
    limit,
  );
  budget.remaining -= initialBudget - shortlistBudget.remaining;
  if (shortlisted.outcome !== 'no-ko' || budget.remaining <= 0)
    return shortlisted;

  onProgress?.('Expanding counter candidates');
  const expandedBudget = budget.remaining;
  const expanded = searchFullBattleAtSafety(
    input,
    expandedBudget,
    loadoutOverride,
    loadoutChoices,
    onProgress,
    budget,
    false,
    limit,
  );
  const shortlistRemaining =
    shortlisted.remainingOpponentIds?.length ?? Number.MAX_SAFE_INTEGER;
  const expandedRemaining =
    expanded.remainingOpponentIds?.length ?? Number.MAX_SAFE_INTEGER;
  const shortlistCost = fullPlanSearchCosts.get(shortlisted);
  const expandedCost = fullPlanSearchCosts.get(expanded);
  const best =
    expanded.outcome !== 'no-ko' ||
    expandedRemaining < shortlistRemaining ||
    (expandedRemaining === shortlistRemaining &&
      (!shortlistCost ||
        (expandedCost && compareCosts(expandedCost, shortlistCost) < 0)))
      ? expanded
      : shortlisted;
  best.decisionTrace = [
    ...(shortlisted.decisionTrace ?? []),
    ...(expanded.decisionTrace ?? []),
  ];
  best.notes.push(
    'The initial counter shortlist did not produce a complete plan; the search expanded to other candidates.',
  );
  return best;
}

function searchFullBattleAtSafety(
  input: FullAutoPlanInput,
  searchNodeBudget: number,
  loadoutOverride: ReadonlyMap<string, string | undefined> | undefined,
  loadoutChoices: ItemLoadoutChoices | undefined,
  onProgress: ((message: string) => void) | undefined,
  sharedBudget: FullPlanSearchBudget,
  shortlistOnly: boolean,
  counterCandidateLimit: number,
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
  const continuing = input.continuationActions !== undefined;
  const enteredHistory = input.continuationActions ?? [];
  const lastEndTurn = enteredHistory
    .map((action) => action.type)
    .lastIndexOf('end-turn');
  if (
    enteredHistory
      .slice(lastEndTurn + 1)
      .some((action) => action.type === 'move' || action.type === 'switch')
  ) {
    throw new Error(
      'Complete the current turn before planning from this point.',
    );
  }

  const loadout = {
    items: new Map(loadoutOverride ?? []),
    choices:
      loadoutChoices ??
      (continuing && !input.allowContinuationSetupChanges
        ? new Map()
        : rankLoadoutItemChoices(
            continuing
              ? { ...input, attackerRoster: continuationLoadoutRoster(input) }
              : input,
            input.availableItems,
            decisionTrace,
          )),
  };
  const history: BattlePlanAction[] =
    continuing && loadout.items.size
      ? [
          ...enteredHistory,
          {
            id: nextId('items'),
            actor: 'attacker',
            type: 'state',
            itemChanges: Object.fromEntries(loadout.items),
          },
        ]
      : [...enteredHistory];
  const attackerRoster = input.attackerRoster.map((entry) =>
    !continuing && loadout.items.has(entry.id)
      ? {
          ...entry,
          combatant: { ...entry.combatant, item: loadout.items.get(entry.id) },
        }
      : entry,
  );
  input = {
    ...input,
    attackerRoster,
    initialPartyState: withoutUntouchedPartyState(input.initialPartyState),
  };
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
    !continuing &&
    (!input.lockStartingAttacker ||
      (startingState?.maxHp !== undefined && startingState.hp.max === 0));
  const leadCandidates = canChooseLead ? availableStarts : [planStart];
  const preview = history.length
    ? continueBattleState(
        createInitialBattleState(input, start.id, new Map()),
        history,
        buildBattlePlanResults({
          generation,
          attacker: start.combatant,
          defender: opponent.combatant,
          field: input.field,
          actions: history,
          attackerRoster: input.attackerRoster,
          defenderRoster: input.defenderRoster,
          attackerRosterId: start.id,
          defenderRosterId: input.defenderRosterId,
          initialPartyState: input.initialPartyState,
        }),
        input.attackerRoster,
      )
    : undefined;
  const matchupInput = preview
    ? {
        ...input,
        field: preview.results.at(-1)?.field ?? input.field,
        attackerRoster: input.attackerRoster.map((entry) =>
          snapshotBattleRosterEntry(entry, preview, input),
        ),
        defenderRoster: input.defenderRoster.map((entry) =>
          snapshotBattleRosterEntry(entry, preview, input),
        ),
      }
    : input;
  const {
    matchupAnalyses,
    matchupMatrix,
    answerSets,
    bossOpponent,
    answerSetsOutput,
  } = analyzeMatchups(matchupInput, decisionTrace, Boolean(preview), preview);
  const leadCosts =
    beamWidth === 1 && !history.length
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
              opponentMoves: input.opponentMoves,
              preferRemainingHp: false,
              initialPartyState: input.initialPartyState,
            },
            [entry.combatant.item],
            decisionTrace,
          )[0];
          const baseCost = candidateCost(candidate, false);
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
          return { entry, cost, reservePenalty, trace: entryTrace };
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
  const diagnosticItemChanges = Object.fromEntries(
    [...loadout.items].map(([id, item]) => [id, item ?? null]),
  );
  for (const { entry, cost, reservePenalty, trace } of leadCosts) {
    if (!trace) continue;
    trace.status = entry.id === planStart.id ? 'selected' : 'rejected';
    trace.reason =
      entry.id === planStart.id
        ? 'Selected as the lead for the first matchup.'
        : canChooseLead
          ? 'Another lead was preferred by the first-matchup ranking; ties keep the earlier choice.'
          : 'Starting lead is locked for the continued fight.';
    trace.leadSelection = {
      safety: input.safety ?? 'any',
      itemChanges: diagnosticItemChanges,
      candidateId: entry.id,
      selectedId: planStart.id,
      leadLocked: !canChooseLead,
      candidateCost: cost,
      selectedCost: leadCost,
      reservePenalty,
    };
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
  ): BattleState =>
    advanceBattleState(previous, added, simulate, attackerId, defenderId);

  const snapshot = (
    entry: BattlePlanRosterEntry,
    state: BattleState,
  ): BattlePlanRosterEntry => snapshotBattleRosterEntry(entry, state, input);

  const defenderMovesFor = (state: BattleState) =>
    stateResponses(input, state, Boolean(history.length));

  const alive = aliveBattleRoster;
  const carriedPartyIds = new Set(
    input.initialPartyState || continuing
      ? input.attackerRoster
          .filter((entry) => entry.source === 'party')
          .map((entry) => entry.id)
      : [],
  );
  if (input.initialPartyState || continuing)
    carriedPartyIds.add(input.attackerRosterId);
  if (continuing) {
    for (const action of history) {
      if (action.actor !== 'attacker') continue;
      if (action.type === 'switch') carriedPartyIds.add(action.targetPokemonId);
      if (action.type === 'move' && action.pokemonId)
        carriedPartyIds.add(action.pokemonId);
    }
  }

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
  const initialState = (leadId: string): BattleState => {
    const initial = createInitialBattleState(
      input,
      leadId,
      initialHpDistribution,
    );
    return history.length
      ? continueBattleState(
          initial,
          history,
          simulate([...history], leadId),
          input.attackerRoster,
        )
      : initial;
  };
  let states =
    beamWidth > 1 && canChooseLead
      ? leadCandidates.map((entry) => initialState(entry.id))
      : [initialState(planStart.id)];
  const initialNotes: string[] = [];
  initialNotes.push(
    history.length
      ? input.allowContinuationSetupChanges
        ? 'Continues from the entered actions; party additions and item changes apply from this point.'
        : 'Continues from the entered actions; held items cannot be changed mid-fight.'
      : 'Held items are prepared before battle; bag items are not used mid-fight.',
  );
  if (history.length) {
    initialNotes.push('The safety setting applies to the remaining fight.');
  } else if (input.initialPartyState) {
    initialNotes.push(
      'Carried HP, status, and held-item condition are preserved.',
    );
  } else if (loadout.items.size === 0) {
    initialNotes.push(
      input.availableItems
        ? 'No item in your bag improves on what the party already holds.'
        : 'Current held items already suit the plan.',
    );
  } else if (!input.availableItems) {
    initialNotes.push(
      'No bag is loaded, so item stock is treated as unlimited.',
    );
  }
  const limit = (input.attackerRoster.length + input.defenderRoster.length) * 4;

  const safeAnswersForState = (defenderId: string, state: BattleState) =>
    safeAnswersFor(input, matchupAnalyses, defenderId, state);
  const { stateCost, compareStates, describeState } = createBattleStateScorer({
    beamWidth,
    input,
    matchupAnalyses,
    safeAnswersFor: safeAnswersForState,
    carriedPartyIds,
    allowPartyAdditions:
      !continuing || Boolean(input.allowContinuationSetupChanges),
  });

  const retainBestStates = createBattleStateRetainer({
    beamWidth,
    field: input.field,
    attackerRoster: input.attackerRoster,
    defenderRoster: input.defenderRoster,
    initialPartyState: input.initialPartyState,
    preserveStrictAlternates:
      input.safety === 'no-death' || input.safety === 'crit-safe',
    matchupAnalyses,
    stateCost,
    compareStates,
    carriedPartyIds,
  });

  const searchBudget = sharedBudget ?? { remaining: searchNodeBudget };
  let nodeBudgetReached = false;
  let conditionalBudgetReached = false;
  const solveConditionalBranches = (
    prefix: BattleState,
    policy: AutoPlanConditionalPlan,
    branches: readonly {
      actions: readonly BattlePlanAction[];
      state: BattleState;
    }[],
    beforePolicy?: AutoPlanConditionalPlan,
  ): BattleState | undefined => {
    const fail = (reason: string): undefined => {
      const follow = activeLineFollower();
      const expected = follow?.next(prefix.actions, prefix.leadId);
      // Other switch-ins and moves tried from this position are not the line's.
      if (
        expected &&
        (!expected.choice ||
          policy.attackerMove ===
            (expected.kind === 'switch'
              ? `Switch to ${follow!.label(expected.choice)}`
              : expected.choice))
      )
        follow!.note(
          expected.depth,
          `Not every opponent response could be continued (${policy.attackerMove}): ${reason}`,
        );
      recordDecision(
        decisionTrace,
        'conditional continuation',
        policy.attackerMove,
        1_000_000,
        undefined,
        'rejected',
        reason,
      );
      return undefined;
    };
    const continuations = new Map<
      string,
      { actions: readonly BattlePlanAction[]; next?: AutoPlanConditionalPlan }
    >();
    const party = new Set(carriedPartyIds);
    party.add(prefix.leadId);
    let representative: BattleState | undefined;
    let worstCost: BattleCost | undefined;
    let faintProbability = 0;

    const collectParty = (actions: readonly BattlePlanAction[]) => {
      for (const action of actions) {
        if (action.actor !== 'attacker') continue;
        if (action.type === 'switch') party.add(action.targetPokemonId);
        if (action.type === 'move' && action.pokemonId)
          party.add(action.pokemonId);
      }
    };
    const collectPolicyParty = (branchPolicy: AutoPlanConditionalPlan) => {
      for (const response of branchPolicy.responses) {
        collectParty(response.actions);
        if (response.next) collectPolicyParty(response.next);
      }
    };

    const validOpponentReplacements = (
      actions: readonly BattlePlanAction[],
      results: ReturnType<typeof simulate>,
    ): boolean => {
      if (!input.useRunAndBunAi) return true;
      for (let index = history.length; index < actions.length; index++) {
        const action = actions[index];
        if (action.actor !== 'defender' || action.type !== 'switch') continue;
        const previous = continueBattleState(
          createInitialBattleState(input, prefix.leadId, new Map()),
          actions.slice(0, index),
          results.slice(0, index),
          input.attackerRoster,
        );
        if (!previous.fainted.has(previous.defenderId)) continue;
        const playerEntry = findEntry(
          input.attackerRoster,
          previous.attackerId,
        );
        if (!playerEntry) return false;
        const player = snapshot(playerEntry, previous).combatant;
        const candidates = alive(input.defenderRoster, previous).map((entry) =>
          snapshot(entry, previous),
        );
        const ranked = chooseAiSwitchIn({
          generation,
          player,
          playerHp: player.currentHp,
          playerMoves: entryMoves(playerEntry).map((move) => move.name),
          field: previous.results.at(-1)?.field ?? input.field,
          useCombatantTypes: Boolean(history.length),
          candidates: candidates.map((entry) => ({
            id: entry.id,
            combatant: entry.combatant,
            moves: entry.moves.map((move) => move.name),
          })),
        });
        if ((ranked[0]?.id ?? candidates[0]?.id) !== action.targetPokemonId)
          return false;
      }
      return true;
    };

    const policyWins = (
      branchPolicy: AutoPlanConditionalPlan,
      actions: readonly BattlePlanAction[],
    ): boolean => {
      for (const response of branchPolicy.responses) {
        const path = [...actions, ...response.actions];
        if (response.next) {
          if (!policyWins(response.next, path)) return false;
          continue;
        }
        if (searchBudget.remaining <= 0) {
          nodeBudgetReached = true;
          return false;
        }
        searchBudget.remaining--;
        const results = simulate([...path], prefix.leadId);
        if (
          results
            .slice(history.length)
            .some((step) => step.error || step.attackerHp.min === 0)
        )
          return false;
        if (!validOpponentReplacements(path, results)) return false;
        const end = continueBattleState(
          createInitialBattleState(input, prefix.leadId, new Map()),
          path,
          results,
          input.attackerRoster,
        );
        if (alive(input.defenderRoster, end).length !== 0) return false;
      }
      return true;
    };

    const branchKeys = branches.map((branch, branchIndex) => {
      if (
        branch.state.results.length !==
        prefix.actions.length + branch.actions.length
      )
        return `unique:${branchIndex}`;
      let skippedAfterKo = false;
      const actions = branch.actions.map((action, index) => {
        const resultIndex = prefix.actions.length + index;
        const step = branch.state.results[resultIndex];
        const previous = branch.state.results[resultIndex - 1];
        if (
          action.actor === 'defender' &&
          action.type === 'move' &&
          step?.action.type === 'move' &&
          step.action.move.skipped &&
          previous?.defenderHp.max === 0
        ) {
          skippedAfterKo = true;
          return {
            actor: 'defender',
            type: 'skipped-after-ko',
            pokemonId: action.pokemonId,
          };
        }
        return Object.fromEntries(
          Object.entries(action).filter(([key]) => key !== 'id'),
        );
      });
      return skippedAfterKo ? JSON.stringify(actions) : `unique:${branchIndex}`;
    });
    const remainingBranchKeys = new Set(branchKeys);
    const solvedBranches = new Map<
      string,
      { actions: readonly BattlePlanAction[]; next?: AutoPlanConditionalPlan }
    >();
    for (const [index, branch] of branches.entries()) {
      if (searchBudget.remaining <= 0) {
        nodeBudgetReached = true;
        return fail('The shared search budget was exhausted.');
      }
      searchBudget.remaining--;
      const branchKey = branchKeys[index];
      const cached = solvedBranches.get(branchKey);
      if (cached) {
        if (
          !policyWins(
            {
              turn: policy.turn,
              attackerMove: policy.attackerMove,
              responses: [
                {
                  opponentMove: '',
                  actions: cached.actions,
                  next: cached.next,
                },
              ],
            },
            branch.state.actions,
          )
        )
          return fail('An equivalent response continuation is unsafe.');
        continuations.set(
          JSON.stringify(branch.actions.map((action) => action.id)),
          cached,
        );
        continue;
      }
      remainingBranchKeys.delete(branchKey);
      const branchNodeBudget = Math.min(
        searchBudget.remaining,
        Math.max(
          20,
          Math.floor(searchBudget.remaining / (remainingBranchKeys.size + 2)),
        ),
      );
      const branchBudget = { remaining: branchNodeBudget };
      const continuation = searchFullBattleAtSafety(
        {
          ...input,
          attackerRosterId: prefix.leadId,
          defenderRosterId: opponent.id,
          lockStartingAttacker: true,
          continuationActions: branch.state.actions,
          allowContinuationSetupChanges:
            !continuing || input.allowContinuationSetupChanges,
        },
        searchNodeBudget,
        new Map(),
        new Map(),
        onProgress,
        branchBudget,
        shortlistOnly,
        counterCandidateLimit,
      );
      searchBudget.remaining -= branchNodeBudget - branchBudget.remaining;
      if (continuation.outcome !== 'guaranteed-ko') {
        if (branchBudget.remaining <= 0) conditionalBudgetReached = true;
        if (searchBudget.remaining <= 0) {
          nodeBudgetReached = true;
          return fail('The shared search budget was exhausted.');
        }
        return fail(
          'No guaranteed safe continuation was found for a response within the search limits.',
        );
      }
      const results = simulate(continuation.actions, prefix.leadId);
      if (
        results
          .slice(history.length)
          .some((step) => step.error || step.attackerHp.min === 0)
      )
        return fail('A response continuation contains an error or faint.');
      if (!validOpponentReplacements(continuation.actions, results))
        return fail(
          'The opponent selects a different replacement in this branch.',
        );
      const finalState = continueBattleState(
        createInitialBattleState(input, prefix.leadId, new Map()),
        continuation.actions,
        results,
        input.attackerRoster,
      );
      if (alive(input.defenderRoster, finalState).length !== 0)
        return fail('A response continuation does not defeat every opponent.');
      collectParty(continuation.actions);
      if (continuation.conditionalPlan)
        collectPolicyParty(continuation.conditionalPlan);
      if (party.size > MAX_PARTY_SIZE)
        return fail(
          'The conditional branches require more than six party members.',
        );

      const suffix = continuation.actions.slice(branch.state.actions.length);
      let policyStart = suffix.length;
      if (continuation.conditionalPlan) {
        const firstActionIds = new Set(
          continuation.conditionalPlan.responses.flatMap((response) =>
            response.actions.map((action) => action.id),
          ),
        );
        policyStart = suffix.findIndex((action) =>
          firstActionIds.has(action.id),
        );
        if (policyStart < 0)
          return fail(
            'The continuation policy does not match its action list.',
          );
        if (
          !policyWins(continuation.conditionalPlan, [
            ...branch.state.actions,
            ...suffix.slice(0, policyStart),
          ])
        )
          return fail(
            'A conditional continuation has an incomplete or unsafe path.',
          );
      }
      const solved = {
        actions: suffix.slice(0, policyStart),
        next: continuation.conditionalPlan,
      };
      continuations.set(
        JSON.stringify(branch.actions.map((action) => action.id)),
        solved,
      );
      solvedBranches.set(branchKey, solved);
      const cost = fullPlanSearchCosts.get(continuation);
      if (
        !representative ||
        (cost && worstCost && compareCosts(cost, worstCost) > 0)
      ) {
        representative = finalState;
        worstCost = cost;
      }
      faintProbability = Math.max(
        faintProbability,
        continuation.estimatedFaintProbability ?? 0,
      );
    }

    const resolved = attachConditionalContinuations(policy, continuations);
    if (!resolved || !representative)
      return fail('The response policy does not match the simulated branches.');
    const currentPolicy = beforePolicy
      ? appendConditionalContinuation(beforePolicy, resolved)
      : resolved;
    return {
      ...representative,
      outcome: 'guaranteed-ko',
      finished: true,
      faintProbability,
      conditionalPlan: prefix.conditionalPlan
        ? appendConditionalContinuation(prefix.conditionalPlan, currentPolicy)
        : currentPolicy,
    };
  };
  const follow = activeLineFollower();
  // Continuations searched for opponent responses carry a longer history.
  const atFollowRoot = history.length === follow?.historyLength;
  if (
    follow &&
    !history.length &&
    !states.some((state) => state.leadId === follow.leadId)
  )
    follow.note(
      0,
      `${follow.label(follow.leadId)} was not chosen to lead at search width ${beamWidth}.`,
    );
  for (let iteration = 0; iteration < limit; iteration++) {
    onProgress?.(`searching battle step ${iteration + 1} of at most ${limit}`);
    const expanded: BattleState[] = [];
    const stateTraces = new Map<BattleState, AutoPlanDecisionTraceEntry>();
    let checkpointExamined = false;
    stateExpansion: for (const state of states) {
      if (state.finished) {
        expanded.push(state);
        continue;
      }
      const defenderLeft = alive(input.defenderRoster, state);
      const usedAttackerIds = usedBattlePartyIds(state, carriedPartyIds);
      const pendingAttacker =
        !state.fainted.has(state.attackerId) &&
        state.results.at(-1)?.chargingMoves?.[state.attackerId];
      const attackerLeft = alive(input.attackerRoster, state).filter(
        (entry) =>
          (!pendingAttacker || entry.id === state.attackerId) &&
          (usedAttackerIds.has(entry.id) ||
            ((!continuing || input.allowContinuationSetupChanges) &&
              usedAttackerIds.size < MAX_PARTY_SIZE)),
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
        const nextDefender = predictNextDefender(
          input,
          state,
          defenderLeft,
          Boolean(history.length),
        );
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
        const replacement = advance(state, added, nextAttacker, nextDefender);
        expanded.push(
          state.conditionalPlan
            ? {
                ...replacement,
                conditionalPlan: appendConditionalActions(
                  state.conditionalPlan,
                  added,
                ),
              }
            : replacement,
        );
        continue;
      }

      const defenderEntry = findEntry(input.defenderRoster, state.defenderId)!;
      const responsesBeforeSwitch = attackerFainted
        ? []
        : defenderMovesFor(state);
      const safeAnswers = new Set(safeAnswersForState(defenderEntry.id, state));
      const rankedCounters = attackerLeft
        .map((entry) => {
          const analysis = matchupAnalyses.get(
            `${entry.id}\u0000${defenderEntry.id}`,
          );
          const quality =
            analysis && safeAnswers.has(entry.id)
              ? counterQualityFor(
                  input,
                  analysis,
                  entry.id,
                  defenderEntry.id,
                  state,
                )
              : 0;
          const riskyTurns =
            input.safety === 'any' && analysis?.turnsToKo !== null
              ? analysis?.turnsToKo
              : undefined;
          return { entry, quality, riskyTurns };
        })
        .filter(
          ({ quality, riskyTurns }) => quality > 0 || riskyTurns !== undefined,
        )
        .sort(
          (a, b) =>
            b.quality - a.quality ||
            (a.riskyTurns ?? Number.MAX_SAFE_INTEGER) -
              (b.riskyTurns ?? Number.MAX_SAFE_INTEGER),
        );
      const counterTargets = input.searchCounterSwitches
        ? attackerLeft
            .flatMap((entry) => {
              const analysis = matchupAnalyses.get(
                `${entry.id}\u0000${defenderEntry.id}`,
              );
              return analysis && analysis.minDamage > 0
                ? [{ entry, analysis }]
                : [];
            })
            .sort(
              (a, b) =>
                Number(b.analysis.safe) - Number(a.analysis.safe) ||
                (a.analysis.turnsToKo ?? Number.MAX_SAFE_INTEGER) -
                  (b.analysis.turnsToKo ?? Number.MAX_SAFE_INTEGER) ||
                Number(b.entry.id === state.attackerId) -
                  Number(a.entry.id === state.attackerId) ||
                b.analysis.minDamage - a.analysis.minDamage,
            )
        : [];
      const target = counterTargets[0];
      const pivotCandidates = target
        ? attackerLeft
            .filter(
              (entry) =>
                entry.id !== state.attackerId && entry.id !== target.entry.id,
            )
            .flatMap((entry) => {
              const analysis = matchupAnalyses.get(
                `${entry.id}\u0000${defenderEntry.id}`,
              );
              if (!analysis) return [];
              const hp =
                state.hp.get(entry.id) ??
                input.initialPartyState?.[entry.id]?.hp.min ??
                (entry.combatant.currentHp > 0
                  ? entry.combatant.currentHp
                  : analysis.attackerMaxHp);
              return [{ entry, margin: hp - analysis.opponentDamage }];
            })
            .sort((a, b) => b.margin - a.margin)
        : [];
      const pivotSlots = Math.min(
        pivotCandidates.length,
        Math.max(1, Math.floor(counterCandidateLimit / 2)),
      );
      const shortlistedIds = new Set(
        input.searchCounterSwitches
          ? counterTargets
              .filter(({ entry }) => entry.id !== state.attackerId)
              .slice(0, counterCandidateLimit - pivotSlots)
              .map(({ entry }) => entry.id)
          : rankedCounters
              .slice(0, counterCandidateLimit)
              .map(({ entry }) => entry.id),
      );
      const pivotIds = new Set(
        shortlistOnly ? [] : pivotCandidates.map(({ entry }) => entry.id),
      );
      for (const candidate of pivotCandidates) {
        if (shortlistedIds.size >= counterCandidateLimit) break;
        if (shortlistedIds.has(candidate.entry.id)) continue;
        shortlistedIds.add(candidate.entry.id);
        pivotIds.add(candidate.entry.id);
        recordDecision(
          decisionTrace,
          `counter switch shortlist vs ${defenderEntry.label}`,
          `${candidate.entry.label} then ${target!.entry.label}`,
          0,
          undefined,
          'considered',
          'Estimated pivot toward a potential counter; every switch and response requires simulation.',
        );
      }
      for (const { entry } of counterTargets) {
        if (shortlistedIds.size >= counterCandidateLimit) break;
        if (entry.id !== state.attackerId) shortlistedIds.add(entry.id);
      }
      for (const { entry } of rankedCounters) {
        if (shortlistedIds.size >= counterCandidateLimit) break;
        shortlistedIds.add(entry.id);
      }
      const attackers = [
        ...attackerLeft.filter((entry) => entry.id === state.attackerId),
        ...attackerLeft.filter(
          (entry) =>
            entry.id !== state.attackerId && shortlistedIds.has(entry.id),
        ),
        ...attackerLeft.filter(
          (entry) =>
            entry.id !== state.attackerId && !shortlistedIds.has(entry.id),
        ),
      ];
      let generated = false;
      let conditionalVictory = false;
      const expected = follow?.next(state.actions, state.leadId);
      if (atFollowRoot && expected && expected.depth === follow!.only)
        checkpointExamined = true;
      const expectedId =
        expected?.kind === 'switch' ? expected.choice : state.attackerId;
      const expandedBefore = expanded.length;
      if (expected && !attackers.some((entry) => entry.id === expectedId))
        follow!.note(
          expected.depth,
          `${follow!.label(expectedId)} is not available: fainted, mid-charge, or the party already has ${MAX_PARTY_SIZE}.`,
        );
      for (const entry of attackers) {
        const switching = entry.id !== state.attackerId;
        const noteChoice = (message: string) => {
          if (expected && entry.id === expectedId)
            follow!.note(expected.depth, message);
        };
        if (shortlistOnly && switching && !shortlistedIds.has(entry.id)) {
          noteChoice(
            `${entry.label} was left out of the counter shortlist (limit ${counterCandidateLimit}) in the first pass.`,
          );
          continue;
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
            const responses = responsesBeforeSwitch.length
              ? responsesBeforeSwitch
              : [undefined];
            const conditionalResponses: AutoPlanConditionalPlan['responses'][number][] =
              [];
            const switchBranches = responses.map((hit) => {
              const responseActions = [
                ...incoming,
                ...switchResponseActions(input, state, hit),
              ];
              const branch = advance(
                state,
                responseActions,
                entry.id,
                state.defenderId,
              );
              const incomingEntry = snapshot(entry, state);
              const currentDefender = snapshot(defenderEntry, state);
              const switchRisk = estimateLineFaintProbability(
                {
                  generation,
                  field: state.results.at(-1)?.field ?? input.field,
                  attacker: incomingEntry.combatant,
                  defender: currentDefender.combatant,
                  attackerRoster: [incomingEntry],
                  defenderRoster: [currentDefender],
                  attackerRosterId: entry.id,
                  defenderRosterId: defenderEntry.id,
                  attackerMoves: entryMoves(entry),
                  defenderMoves: entryMoves(defenderEntry),
                  useRunAndBunAi: input.useRunAndBunAi,
                  safety: input.safety,
                  opponentMoves: input.opponentMoves,
                  initialHpDistribution: state.hpDistributions,
                  simulationHistory: state.results.length
                    ? {
                        generation,
                        attacker: findEntry(input.attackerRoster, state.leadId)!
                          .combatant,
                        defender: opponent.combatant,
                        field: input.field,
                        actions: state.actions,
                        attackerRoster: input.attackerRoster,
                        defenderRoster: input.defenderRoster,
                        attackerRosterId: state.leadId,
                        defenderRosterId: input.defenderRosterId,
                        initialPartyState: input.initialPartyState,
                      }
                    : undefined,
                },
                {
                  actions: responseActions.slice(1),
                  results: branch.results.slice(state.actions.length + 1),
                  sleepServed: false,
                  setupUsed: 0,
                  statusUsed: false,
                },
                entry.id,
              );
              branch.hpDistributions = new Map([
                ...branch.hpDistributions,
                [entry.id, switchRisk.hpDistribution],
              ]);
              branch.faintProbability =
                1 -
                [...branch.hpDistributions.values()].reduce(
                  (survival, distribution) =>
                    survival * (1 - (distribution.get(0) ?? 0)),
                  1,
                );
              const unsafe =
                branch.fainted.has(entry.id) ||
                (strict &&
                  branch.results
                    .slice(state.results.length)
                    .some((step) => step.attackerHp.min === 0));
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
                  branch.results
                    .slice(state.results.length)
                    .some((step) => step.attackerHp.min === 0)),
            );
            if (unsafeBranch && strict) {
              trial = unsafeBranch;
              rejectionReason =
                'Rejected because at least one considered opponent response makes this switch unsafe.';
            } else {
              trial = [...switchBranches].sort(
                (a, b) => (a.hp.get(entry.id) ?? 0) - (b.hp.get(entry.id) ?? 0),
              )[0]!;
              switchResponsePlan = {
                turn:
                  state.actions.filter((action) => action.type === 'end-turn')
                    .length + 1,
                attackerMove: `Switch to ${entry.label}`,
                responses: conditionalResponses,
              };
              if (
                strict &&
                !conditionalBattleStatesCompatible(switchBranches)
              ) {
                const resolved = solveConditionalBranches(
                  state,
                  switchResponsePlan,
                  switchBranches.map((branch) => ({
                    actions: branch.actions.slice(state.actions.length),
                    state: branch,
                  })),
                );
                if (resolved) {
                  const trace = recordDecision(
                    decisionTrace,
                    `matchup against ${defenderEntry.label}`,
                    `${entry.label} (${entry.id}) (switch); conditional continuation`,
                    0,
                    resolved.hp.get(entry.id),
                    'considered',
                    'Each opponent response has a safe whole-battle continuation.',
                  );
                  expanded.push(resolved);
                  if (trace) stateTraces.set(resolved, trace);
                  generated = true;
                  conditionalVictory = true;
                  break;
                }
                rejectionReason =
                  'Opponent responses leave different states and no safe continuation was found for every branch.';
              }
            }
          }
          if (!rejectionReason && trial.fainted.has(entry.id)) {
            rejectionReason = 'The switch-in faints before it can attack.';
          } else if (
            !rejectionReason &&
            strict &&
            trial.results
              .slice(state.results.length)
              .some((step) => step.attackerHp.min === 0)
          ) {
            rejectionReason =
              'Rejected by the strict safety setting because some roll faints the party member.';
          }
        }
        if (rejectionReason) {
          noteChoice(`Switching to ${entry.label}: ${rejectionReason}`);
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

        if (switching && trial.fainted.has(state.defenderId)) {
          if (searchBudget.remaining <= 0) {
            nodeBudgetReached = true;
            break stateExpansion;
          }
          searchBudget.remaining--;
          expanded.push({
            ...trial,
            conditionalPlan: switchResponsePlan
              ? state.conditionalPlan
                ? appendConditionalContinuation(
                    state.conditionalPlan,
                    switchResponsePlan,
                  )
                : switchResponsePlan
              : trial.conditionalPlan,
          });
          generated = true;
          continue;
        }

        const responsesAfterSwitch =
          switching && !attackerFainted ? defenderMovesFor(trial) : [];
        const changesPredictedMove =
          switching &&
          !attackerFainted &&
          (responsesAfterSwitch.length !== responsesBeforeSwitch.length ||
            responsesAfterSwitch.some(
              (move) =>
                !responsesBeforeSwitch.some(
                  (before) => before.name === move.name,
                ),
            ));
        const counterPivot =
          input.searchCounterSwitches &&
          switching &&
          !attackerFainted &&
          pivotIds.has(entry.id);
        if (
          (changesPredictedMove || counterPivot) &&
          searchBudget.remaining > 0
        ) {
          searchBudget.remaining--;
          const pivot = {
            ...trial,
            conditionalPlan: switchResponsePlan
              ? state.conditionalPlan
                ? appendConditionalContinuation(
                    state.conditionalPlan,
                    switchResponsePlan,
                  )
                : switchResponsePlan
              : trial.conditionalPlan,
          };
          const trace = recordDecision(
            decisionTrace,
            `matchup against ${defenderEntry.label}`,
            `${entry.label} (${entry.id}) (switch); reconsider opponent move`,
            0,
            pivot.hp.get(entry.id),
            'considered',
            counterPivot && !changesPredictedMove
              ? 'Retained as a switch-only state to search a route to a counter.'
              : 'Retained as a switch-only state so another switch can be considered.',
          );
          expanded.push(pivot);
          if (trace) stateTraces.set(pivot, trace);
          generated = true;
        } else if (
          switching &&
          expected &&
          follow!.steps[expected.depth + 1]?.kind === 'switch'
        )
          noteChoice(
            'Two switches in a row: the first is not kept on its own because it does not change the predicted opponent move.',
          );
        const attackerSnapshot = snapshot(entry, trial);
        const defenderSnapshot = snapshot(defenderEntry, trial);
        const previousChoiceMove =
          history.length &&
          CHOICE_ITEMS.has(attackerSnapshot.combatant.item ?? '')
            ? [...trial.actions]
                .reverse()
                .find(
                  (action) =>
                    action.actor === 'attacker' &&
                    (action.type === 'switch' ||
                      (action.type === 'state' &&
                        action.itemChanges &&
                        entry.id in action.itemChanges) ||
                      (action.type === 'move' && !action.move.skipped)),
                )
            : undefined;
        follow?.enterMatchup(trial.actions, trial.leadId);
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
            opponentMoves: input.opponentMoves,
            preferRemainingHp: false,
            attackerFirstTurnOut: trial.attackerFirstTurnOut,
            defenderFirstTurnOut: trial.defenderFirstTurnOut,
            attackerLockedMove:
              previousChoiceMove?.type === 'move'
                ? previousChoiceMove.move.name
                : undefined,
            initialPartyState:
              trial.actions.length === 0 ? input.initialPartyState : undefined,
            initialHpDistribution: trial.hpDistributions,
            simulationHistory: history.length
              ? {
                  generation,
                  attacker: findEntry(input.attackerRoster, trial.leadId)!
                    .combatant,
                  defender: opponent.combatant,
                  field: input.field,
                  actions: trial.actions,
                  attackerRoster: input.attackerRoster,
                  defenderRoster: input.defenderRoster,
                  attackerRosterId: trial.leadId,
                  defenderRosterId: input.defenderRosterId,
                  initialPartyState: input.initialPartyState,
                }
              : undefined,
            allowChip: attackerLeft.some((other) => other.id !== entry.id),
          },
          [attackerSnapshot.combatant.item],
          decisionTrace,
          beamWidth,
        );
        follow?.leaveMatchup();
        if (segments.length === 0) {
          noteChoice(`No viable move line was found for ${entry.label}.`);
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
          if (searchBudget.remaining <= 0) {
            nodeBudgetReached = true;
            break stateExpansion;
          }
          searchBudget.remaining--;
          const candidate: Candidate = {
            ...segment,
            turns: segment.turns + (switching ? 1 : 0),
          };
          if (
            strict &&
            (defenderLeft.length > 1 || candidate.chip) &&
            !conditionalOutcomesCompatible(candidate.conditionalOutcomes ?? [])
          ) {
            const resolved = candidate.conditionalPlan
              ? solveConditionalBranches(
                  trial,
                  candidate.conditionalPlan,
                  (candidate.conditionalOutcomes ?? []).map((line) => ({
                    actions: line.actions,
                    state: advance(trial, line.actions),
                  })),
                  switchResponsePlan,
                )
              : undefined;
            if (resolved) {
              const trace = recordDecision(
                decisionTrace,
                `matchup against ${defenderEntry.label}`,
                `${entry.label} (${entry.id})${switching ? ' (switch)' : ''}; conditional continuation`,
                0,
                resolved.hp.get(entry.id),
                'considered',
                'Each opponent response has a safe whole-battle continuation.',
              );
              expanded.push(resolved);
              if (trace) stateTraces.set(resolved, trace);
              generated = true;
              conditionalVictory = true;
              break;
            }
            noteChoice(
              `${entry.label}'s line was dropped: opponent responses leave different states and not all have a safe continuation.`,
            );
            recordDecision(
              decisionTrace,
              `matchup against ${defenderEntry.label}`,
              `${entry.label} (${entry.id})${switching ? ' (switch)' : ''}; conditional continuation`,
              1_000_000,
              lowestAttackerHp(candidate.line),
              'rejected',
              'Opponent responses leave different states and no safe continuation was found for every branch.',
            );
            continue;
          }
          const candidateTrace = recordDecision(
            decisionTrace,
            `matchup against ${defenderEntry.label}`,
            `${entry.label} (${entry.id})${switching ? ' (switch)' : ''}; ${candidate.chip ? 'chip' : candidate.outcome}`,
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
            !candidate.chip &&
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
          if (candidate.outcome !== 'guaranteed-ko' && !candidate.chip) {
            nextState.outcome =
              nextState.outcome === 'no-ko' || candidate.outcome === 'no-ko'
                ? 'no-ko'
                : 'risky-ko';
          }
          if (candidate.outcome === 'no-ko' && !candidate.chip) {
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
        if (conditionalVictory) break;
      }
      if (
        expected &&
        !expanded
          .slice(expandedBefore)
          .some(
            (next) =>
              (follow!.depth(next.actions, next.leadId) ?? 0) > expected.depth,
          )
      )
        follow!.note(
          expected.depth,
          `No state continuing with "${follow!.describe(expected)}" came out of this position.`,
        );
      if (!generated) {
        expanded.push({
          ...state,
          outcome: 'no-ko',
          notes: [
            ...state.notes,
            strict
              ? 'No risk-free line was found against the next opponent within the search limits.'
              : 'No line was found that makes progress against the next opponent within the search limits.',
          ],
          finished: true,
        });
      }
    }
    if (nodeBudgetReached && expanded.length === 0) expanded.push(...states);
    const { retained: nextStates, rejected } = retainBestStates(expanded);
    const retainedStates = new Set(nextStates);
    if (follow && atFollowRoot) {
      for (const candidateState of expanded) {
        const matched = follow.depth(
          candidateState.actions,
          candidateState.leadId,
        );
        if (matched === null) continue;
        if (atFollowRoot) follow.generated(matched);
        if (retainedStates.has(candidateState)) {
          if (atFollowRoot) follow.kept(matched);
          continue;
        }
        const rejection = rejected.get(candidateState);
        const preferred = rejection?.comparison;
        follow.note(
          Math.max(0, matched - 1),
          `State reached, then dropped by the whole-battle beam (${rejection?.cause ?? 'not retained'}, width ${beamWidth})${
            preferred
              ? `. Preferred instead: ${follow.describeActions(preferred.actions)}`
              : '.'
          }`,
        );
      }
      if (nodeBudgetReached)
        follow.note(
          follow.only ?? follow.report().kept,
          'The search node budget ran out before the line was finished.',
        );
    }
    const descriptions = new Map<
      BattleState,
      ReturnType<typeof describeState>
    >();
    const describe = (state: BattleState) => {
      let description = descriptions.get(state);
      if (!description) {
        description = describeState(state);
        descriptions.set(state, description);
      }
      return description;
    };
    for (const [candidateState, trace] of stateTraces) {
      if (!retainedStates.has(candidateState)) {
        trace.status = 'rejected';
        const rejection = rejected.get(candidateState);
        if (rejection) {
          trace.reason =
            rejection.cause === 'duplicate'
              ? 'An equivalent state was preferred.'
              : rejection.cause === 'previously-seen'
                ? 'An equivalent state was already retained in an earlier step.'
                : rejection.cause === 'dominated'
                  ? 'A comparable state had no worse cost and HP.'
                  : 'Not retained within the beam capacity; lead and matchup diversity also affect selection.';
          trace.beamPruning = {
            cause: rejection.cause,
            safety: input.safety ?? 'any',
            width: beamWidth,
            step: iteration + 1,
            itemChanges: diagnosticItemChanges,
            candidate: describe(candidateState),
            ...(rejection.comparison
              ? { comparison: describe(rejection.comparison) }
              : {}),
            ...(rejection.capacity ? { capacity: rejection.capacity } : {}),
          };
        } else {
          trace.reason = 'Not retained by the whole-battle search.';
        }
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
    if (nodeBudgetReached || checkpointExamined) break;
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
  const remainingOpponents = alive(input.defenderRoster, state);
  const outcome =
    remainingOpponents.length > 0
      ? 'no-ko'
      : state.outcome === 'no-ko'
        ? 'risky-ko'
        : state.outcome;
  const finalLead = findEntry(input.attackerRoster, state.leadId)!;
  const notes = buildFullAutoPlanNotes({
    initialNotes,
    attackerRoster: input.attackerRoster,
    state,
    searchNodeBudget,
    nodeBudgetReached,
    bossOpponent,
    answerSets,
    startingAttackerId: start.id,
    finalLead,
  });
  if (remainingOpponents.length > 0) {
    notes.push(
      `Incomplete plan: ${remainingOpponents.length} opponent${remainingOpponents.length === 1 ? ' remains' : 's remain'} undefeated.`,
    );
  }
  if (conditionalBudgetReached) {
    notes.push(
      'A conditional continuation reached its branch budget, which reserves search capacity for other lines.',
    );
  }
  for (const trace of decisionTrace) {
    if (trace.decision === 'lead selection') {
      if (trace.leadSelection) continue;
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
  return finalizeFullAutoPlan({
    input,
    state,
    finalLead,
    outcome,
    notes,
    decisionTrace,
    matchupMatrix,
    answerSets: answerSetsOutput,
    bossOpponent,
    loadout,
    searchCost: stateCost(state),
  });
}
