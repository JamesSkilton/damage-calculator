import type {
  BattlePlanAction,
  BattlePlanRosterEntry,
} from 'domain/battlePlan';
import type { BattleStatBoosts } from 'domain/shared';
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
  appendConditionalContinuation,
  conditionalBattleStatesCompatible,
  conditionalOutcomesCompatible,
} from './autoPlanConditional';
import { hpDistributionFromRange } from './autoPlanHp';
import {
  continuationLoadoutRoster,
  rankLoadoutItemChoices,
} from './autoPlanLoadout';
import { analyzeMatchups, safeAnswersFor } from './autoPlanMatchups';
import {
  SETUP_MOVES,
  CHOICE_ITEMS,
  entryMoves,
  rankDefenderMoves,
  selectDefenderMoves,
  worstCaseMove,
} from './autoPlanMoves';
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
  type BattleState,
} from './autoPlanState';
import { planSegment } from './autoPlanTactical';
import { recordDecision } from './autoPlanTrace';

const MAX_PARTY_SIZE = 6;
export const MAX_FULL_PLAN_SEARCH_NODES = 1500;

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
  searchNodeBudget = MAX_FULL_PLAN_SEARCH_NODES,
  loadoutOverride?: ReadonlyMap<string, string | undefined>,
  loadoutChoices?: ItemLoadoutChoices,
  onProgress?: (message: string) => void,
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
  } = analyzeMatchups(matchupInput, decisionTrace, Boolean(preview));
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
  ): BattleState =>
    advanceBattleState(previous, added, simulate, attackerId, defenderId);

  const snapshot = (
    entry: BattlePlanRosterEntry,
    state: BattleState,
  ): BattlePlanRosterEntry => snapshotBattleRosterEntry(entry, state, input);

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
      useCurrentTypes: Boolean(history.length),
      aiMoves,
      playerMoves: entryMoves(player),
      firstTurnOut: state.defenderFirstTurnOut,
      berry: state.results.at(-1)?.eatenBerries[ai.id] ?? 'no',
      useRunAndBunAi: input.useRunAndBunAi,
    });
    return selectDefenderMoves(ranked, input.safety);
  };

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
  const { stateCost, compareStates } = createBattleStateScorer({
    beamWidth,
    input,
    initialHpDistribution,
    matchupAnalyses,
    answerSets,
    safeAnswersFor: safeAnswersForState,
  });

  const retainBestStates = createBattleStateRetainer({
    beamWidth,
    field: input.field,
    attackerRoster: input.attackerRoster,
    defenderRoster: input.defenderRoster,
    initialPartyState: input.initialPartyState,
    matchupAnalyses,
    stateCost,
    compareStates,
  });

  let searchNodes = 0;
  let nodeBudgetReached = false;
  for (let iteration = 0; iteration < limit; iteration++) {
    onProgress?.(`searching battle step ${iteration + 1} of at most ${limit}`);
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
            : action.actor === 'attacker' &&
                action.type === 'move' &&
                action.pokemonId
              ? [action.pokemonId]
              : [],
        ),
      ]);
      const attackerLeft = alive(input.attackerRoster, state).filter(
        (entry) =>
          usedAttackerIds.has(entry.id) ||
          ((!continuing || input.allowContinuationSetupChanges) &&
            usedAttackerIds.size < MAX_PARTY_SIZE),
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
              useCombatantTypes: Boolean(history.length),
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
        if (switching && !history.length) {
          const safeSwitchIns = safeAnswersForState(state.defenderId, state);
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
                  branch.results
                    .slice(history.length)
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
                    .slice(history.length)
                    .some((step) => step.attackerHp.min === 0)),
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
                  'Opponent responses leave different states; their separate continuations remain unresolved.';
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
            trial.results
              .slice(history.length)
              .some((step) => step.attackerHp.min === 0)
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
            attackerLockedMove:
              previousChoiceMove?.type === 'move'
                ? previousChoiceMove.move.name
                : undefined,
            initialPartyState:
              trial.actions.length === 0 ? input.initialPartyState : undefined,
            initialHpDistribution: state.hpDistributions,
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
            allowChip:
              beamWidth > 1 &&
              trial.attackerFirstTurnOut !== false &&
              attackerLeft.some((other) => other.id !== entry.id),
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
              'Opponent responses leave different states; their separate continuations remain unresolved.',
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
      }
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
  if (alive(input.defenderRoster, state).length > 0) {
    outcome = 'no-ko';
  } else if (outcome === 'no-ko') {
    outcome = 'risky-ko';
  }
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
