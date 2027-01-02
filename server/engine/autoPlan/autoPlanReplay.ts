/**
 * Walks a hand-built line turn by turn and reports which opponent responses the
 * planner would insist on, and which of them the line does not survive.
 * It does not run the search, so it cannot say whether the planner would have
 * generated the line.
 */
import type {
  BattlePlanAction,
  BattlePlanInput,
  BattlePlanMove,
  BattlePlanRosterEntry,
} from 'domain/battlePlan';
import { createBattlePlanResultSimulator } from '../battlePlan/battlePlanSimulation';
import type { AutoPlanInput, FullAutoPlanInput } from './autoPlan.types';
import {
  CHOICE_ITEMS,
  SETUP_MOVES,
  entryMoves,
  splitMoves,
} from './autoPlanMoves';
import {
  predictNextDefender,
  rankStateResponses,
  stateResponses,
  switchResponseActions,
} from './autoPlanResponses';
import {
  MAX_PARTY_SIZE,
  advanceBattleState,
  aliveBattleRoster,
  createInitialBattleState,
  snapshotBattleRosterEntry,
  usedBattlePartyIds,
  type BattleState,
} from './autoPlanState';
import { createMatchupTurns } from './autoPlanTactical';

export interface ReplayResponse {
  move: string;
  /** Run & Bun AI chance, when the AI profile ranked the moves. */
  chance?: number;
  /** The opponent move the line itself assumes. */
  inLine: boolean;
  /** The planner would require the line to survive this move. */
  considered: boolean;
  /** Why the planner would reject the turn. */
  failure?: string;
  /** Lowest and highest HP the active party member can be left on. */
  hp?: { min: number; max: number };
}

export interface ReplayTurn {
  turn: number;
  attacker: string;
  defender: string;
  hp: number;
  action: string;
  responses: ReplayResponse[];
  notes: string[];
}

export interface ReplayReport {
  lead: string;
  party: string[];
  turns: ReplayTurn[];
  remainingOpponents: string[];
  notes: string[];
}

function splitTurns(actions: readonly BattlePlanAction[]) {
  const turns: BattlePlanAction[][] = [[]];
  for (const action of actions) {
    turns.at(-1)!.push(action);
    if (action.type === 'end-turn') turns.push([]);
  }
  return turns.filter((turn) => turn.length > 0);
}

export function replayReferenceLine(
  input: FullAutoPlanInput,
  actions: readonly BattlePlanAction[],
): ReplayReport {
  const { generation } = input;
  const strict = input.safety === 'no-death' || input.safety === 'crit-safe';
  const find = (roster: readonly BattlePlanRosterEntry[], id: string) => {
    const entry = roster.find((candidate) => candidate.id === id);
    if (!entry) throw new Error(`Unknown Pokémon in line: ${id}.`);
    return entry;
  };
  const lead = find(input.attackerRoster, input.attackerRosterId);
  const history: BattlePlanInput = {
    generation,
    field: input.field,
    attacker: lead.combatant,
    defender: find(input.defenderRoster, input.defenderRosterId).combatant,
    actions: [],
    attackerRoster: input.attackerRoster,
    defenderRoster: input.defenderRoster,
    attackerRosterId: lead.id,
    defenderRosterId: input.defenderRosterId,
    initialPartyState: input.initialPartyState,
  };
  const incremental = createBattlePlanResultSimulator(history);
  const simulate = (next: BattlePlanAction[]) => incremental(next);

  const chanceOf = (ranked: { move: BattlePlanMove; score: number }[]) =>
    new Map(
      input.useRunAndBunAi
        ? ranked.map(({ move, score }) => [move.name, score])
        : [],
    );

  function switchResponses(
    state: BattleState,
    action: Extract<BattlePlanAction, { type: 'switch' }>,
    lineMove: string | undefined,
  ): ReplayResponse[] {
    const considered = stateResponses(input, state, false).map(
      (move) => move.name,
    );
    const ranked = rankStateResponses(input, state, false);
    const chances = chanceOf(ranked);
    const names = new Set([...considered, ...(lineMove ? [lineMove] : [])]);
    const defender = find(input.defenderRoster, state.defenderId);
    return [...(names.size ? names : [undefined])].map((name) => {
      const hit = entryMoves(defender).find((move) => move.name === name);
      const branch = advanceBattleState(
        state,
        [action, ...switchResponseActions(input, state, hit)],
        simulate,
        action.targetPokemonId,
        state.defenderId,
      );
      const steps = branch.results.slice(state.results.length);
      const min = Math.min(...steps.map((step) => step.attackerHp.min));
      const failure =
        steps.find((step) => step.error)?.error ??
        (branch.fainted.has(action.targetPokemonId) || (strict && min === 0)
          ? `The switch-in ${min === 0 ? 'can faint' : 'faints'}.`
          : undefined);
      return {
        move: name ?? 'no move',
        chance: name ? chances.get(name) : undefined,
        inLine: name === lineMove,
        considered: !name || considered.includes(name),
        failure,
        hp: { min, max: steps.at(-1)!.attackerHp.max },
      };
    });
  }

  function moveResponses(
    state: BattleState,
    move: BattlePlanMove,
    lineMove: string | undefined,
  ): ReplayResponse[] {
    const attacker = snapshotBattleRosterEntry(
      find(input.attackerRoster, state.attackerId),
      state,
      input,
    );
    const defender = snapshotBattleRosterEntry(
      find(input.defenderRoster, state.defenderId),
      state,
      input,
    );
    const lastChoice = [...state.actions]
      .reverse()
      .find(
        (action) =>
          action.actor === 'attacker' &&
          (action.type === 'switch' ||
            (action.type === 'move' && !action.move.skipped)),
      );
    const matchup: AutoPlanInput = {
      generation,
      attacker: attacker.combatant,
      defender: defender.combatant,
      field: state.results.at(-1)?.field ?? input.field,
      attackerRoster: [attacker],
      defenderRoster: [defender],
      attackerRosterId: attacker.id,
      defenderRosterId: defender.id,
      attackerMoves: entryMoves(attacker),
      defenderMoves: entryMoves(defender),
      useRunAndBunAi: input.useRunAndBunAi,
      safety: input.safety,
      opponentMoves: input.opponentMoves,
      attackerFirstTurnOut: state.attackerFirstTurnOut,
      defenderFirstTurnOut: state.defenderFirstTurnOut,
      attackerLockedMove:
        CHOICE_ITEMS.has(attacker.combatant.item ?? '') &&
        lastChoice?.type === 'move'
          ? lastChoice.move.name
          : undefined,
      initialPartyState: input.initialPartyState,
      simulationHistory: { ...history, actions: state.actions },
    };
    const turns = createMatchupTurns(matchup, attacker.combatant.item)!;
    const line = {
      actions: [],
      results: [],
      sleepServed: false,
      setupUsed: 0,
      statusUsed: false,
      lockedMove: matchup.attackerLockedMove,
      confusionTurns: 0,
    };
    const considered = turns.chooseDefenderMoves(line).map(({ name }) => name);
    const chances = chanceOf(turns.rankResponses(line));
    const names = new Set([...considered, ...(lineMove ? [lineMove] : [])]);
    return [...(names.size ? names : [undefined])].map((name) => {
      const result = turns.playTurnAgainstMove(
        line,
        move,
        name,
        SETUP_MOVES[move.name],
      );
      const steps = 'line' in result ? result.line.results : [];
      return {
        move: name ?? 'no move',
        chance: name ? chances.get(name) : undefined,
        inLine: name === lineMove,
        considered: !name || considered.includes(name),
        failure: 'reason' in result ? result.reason : undefined,
        hp: steps.length
          ? {
              min: Math.min(...steps.map((step) => step.attackerHp.min)),
              max: steps.at(-1)!.attackerHp.max,
            }
          : undefined,
      };
    });
  }

  let state = createInitialBattleState(input, lead.id, new Map());
  const turns: ReplayTurn[] = [];
  for (const segment of splitTurns(actions)) {
    const attackerAction = segment.find(
      (action) =>
        action.actor === 'attacker' &&
        (action.type === 'move' || action.type === 'switch'),
    );
    const defenderAction = segment.find(
      (action) =>
        action.actor === 'defender' &&
        (action.type === 'move' || action.type === 'switch'),
    );
    const lineMove =
      defenderAction?.type === 'move' ? defenderAction.move.name : undefined;
    const attacker = find(input.attackerRoster, state.attackerId);
    const defender = find(input.defenderRoster, state.defenderId);
    const replacement = segment.some(
      (action) => action.type === 'end-turn' && action.replacement,
    );
    const turn: ReplayTurn = {
      turn: turns.length + 1,
      attacker: attacker.label,
      defender: defender.label,
      hp: snapshotBattleRosterEntry(attacker, state, input).combatant.currentHp,
      action: '',
      responses: [],
      notes: [],
    };

    if (replacement) {
      const sentIn = [attackerAction, defenderAction].flatMap((action) =>
        action?.type === 'switch'
          ? [
              find(
                action.actor === 'attacker'
                  ? input.attackerRoster
                  : input.defenderRoster,
                action.targetPokemonId,
              ).label,
            ]
          : [],
      );
      turn.action = `replacement: ${sentIn.join(', ')}`;
      if (defenderAction?.type === 'switch') {
        const predicted = predictNextDefender(
          input,
          state,
          aliveBattleRoster(input.defenderRoster, state),
          false,
        );
        if (predicted !== defenderAction.targetPokemonId)
          turn.notes.push(
            `The planner expects ${find(input.defenderRoster, predicted).label} to be sent out instead.`,
          );
      }
    } else if (attackerAction?.type === 'switch') {
      turn.action = `switch to ${find(input.attackerRoster, attackerAction.targetPokemonId).label}`;
      turn.responses = switchResponses(state, attackerAction, lineMove);
    } else if (attackerAction?.type === 'move') {
      const move = attackerAction.move;
      turn.action = move.name || '(no move recorded)';
      if (!move.name) {
        turn.notes.push(
          'Your move is not recorded, so other opponent responses cannot be tested.',
        );
      } else {
        const moves = splitMoves(
          generation,
          entryMoves(attacker),
          defender.combatant.types,
        );
        if (
          ![...moves.damaging, ...moves.setup, ...moves.status].some(
            ({ name }) => name === move.name,
          )
        )
          turn.notes.push(
            `The planner never chooses ${move.name} in this matchup.`,
          );
        turn.responses = moveResponses(state, move, lineMove);
      }
    } else {
      turn.action = '(incomplete turn)';
    }
    if (segment.some((a) => a.type === 'state' && a.source !== 'turn'))
      turn.notes.push('Includes a manual state edit the planner cannot make.');
    turns.push(turn);

    let attackerId = state.attackerId;
    let defenderId = state.defenderId;
    for (const action of segment) {
      const id =
        action.type === 'switch'
          ? action.targetPokemonId
          : action.type === 'move'
            ? action.pokemonId
            : undefined;
      if (!id) continue;
      if (action.actor === 'attacker') attackerId = id;
      else defenderId = id;
    }
    state = advanceBattleState(
      state,
      segment,
      simulate,
      attackerId,
      defenderId,
    );
    const error = state.results
      .slice(-segment.length)
      .find((step) => step.error)?.error;
    if (error) turn.notes.push(`Simulation error: ${error}`);
  }

  const party = [...usedBattlePartyIds(state, new Set())].map(
    (id) => find(input.attackerRoster, id).label,
  );
  const notes: string[] = [];
  if (party.length > MAX_PARTY_SIZE)
    notes.push(
      `The line uses ${party.length} Pokémon; the planner allows ${MAX_PARTY_SIZE}.`,
    );
  return {
    lead: lead.label,
    party,
    turns,
    remainingOpponents: aliveBattleRoster(input.defenderRoster, state).map(
      ({ label }) => label,
    ),
    notes,
  };
}
