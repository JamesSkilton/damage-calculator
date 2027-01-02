/** How the whole-battle search predicts what the opponent does from a battle state. */
import type { BattleStatBoosts } from 'domain/shared';
import type {
  BattlePlanAction,
  BattlePlanMove,
  BattlePlanRosterEntry,
} from 'domain/battlePlan';
import { chooseAiSwitchIn } from '../runAndBunAi';
import { nextId } from './autoPlanActions';
import type { FullAutoPlanInput } from './autoPlan.types';
import {
  SETUP_MOVES,
  entryMoves,
  rankDefenderMoves,
  selectDefenderMoves,
  worstCaseMove,
} from './autoPlanMoves';
import { snapshotBattleRosterEntry, type BattleState } from './autoPlanState';

const findEntry = (
  roster: readonly BattlePlanRosterEntry[],
  id: string,
): BattlePlanRosterEntry => roster.find((entry) => entry.id === id)!;

export function rankStateResponses(
  input: FullAutoPlanInput,
  state: BattleState,
  continuing: boolean,
) {
  const ai = findEntry(input.defenderRoster, state.defenderId);
  const player = findEntry(input.attackerRoster, state.attackerId);
  return rankDefenderMoves({
    generation: input.generation,
    ai: snapshotBattleRosterEntry(ai, state, input).combatant,
    player: snapshotBattleRosterEntry(player, state, input).combatant,
    field: state.results.at(-1)?.field ?? input.field,
    useCurrentTypes: continuing,
    aiMoves: entryMoves(ai),
    playerMoves: entryMoves(player),
    firstTurnOut: state.defenderFirstTurnOut,
    berry: state.results.at(-1)?.eatenBerries[ai.id] ?? 'no',
    useRunAndBunAi: input.useRunAndBunAi,
    requireProbabilities: input.safety === 'no-death' && !!input.opponentMoves,
  });
}

/** The opponent moves a plan has to answer from this state. */
export function stateResponses(
  input: FullAutoPlanInput,
  state: BattleState,
  continuing: boolean,
): BattlePlanMove[] {
  const pending = state.results.at(-1)?.chargingMoves?.[state.defenderId];
  if (pending) return [pending];
  return selectDefenderMoves(
    rankStateResponses(input, state, continuing),
    input.safety,
    input.opponentMoves,
  );
}

/** The opponent's half of a turn spent switching, including the turn's end. */
export function switchResponseActions(
  input: FullAutoPlanInput,
  state: BattleState,
  hit: BattlePlanMove | undefined,
): BattlePlanAction[] {
  const actions: BattlePlanAction[] = [];
  if (hit) {
    actions.push({
      id: nextId('defender'),
      actor: 'defender',
      type: 'move',
      move: {
        ...worstCaseMove(input.generation, hit, input.safety),
        isCrit: input.safety === 'crit-safe' || hit.isCrit,
      },
    });
    const setup = SETUP_MOVES[hit.name];
    if (setup) {
      const defender = findEntry(input.defenderRoster, state.defenderId);
      const base =
        state.results.at(-1)?.boosts[defender.id] ?? defender.combatant.boosts;
      const boosts = { ...base };
      for (const [stat, stages] of Object.entries(setup)) {
        const key = stat as keyof BattleStatBoosts;
        boosts[key] = Math.max(-6, Math.min(6, (boosts[key] ?? 0) + stages));
      }
      actions.push({
        id: nextId('state'),
        actor: 'defender',
        type: 'state',
        source: 'turn',
        boosts,
      });
    }
  }
  actions.push({ id: nextId('end-turn'), actor: 'attacker', type: 'end-turn' });
  return actions;
}

/** The opponent the planner expects to be sent out after a knockout. */
export function predictNextDefender(
  input: FullAutoPlanInput,
  state: BattleState,
  defenderLeft: readonly BattlePlanRosterEntry[],
  continuing: boolean,
): string {
  const playerEntry = findEntry(input.attackerRoster, state.attackerId);
  const player = snapshotBattleRosterEntry(playerEntry, state, input).combatant;
  const candidates = defenderLeft.map((entry) =>
    snapshotBattleRosterEntry(entry, state, input),
  );
  const ranked = input.useRunAndBunAi
    ? chooseAiSwitchIn({
        generation: input.generation,
        player,
        playerHp: player.currentHp,
        playerMoves: entryMoves(playerEntry).map((move) => move.name),
        field: state.results.at(-1)?.field ?? input.field,
        useCombatantTypes: continuing,
        candidates: candidates.map((entry) => ({
          id: entry.id,
          combatant: entry.combatant,
          moves: entry.moves.map((move) => move.name),
        })),
      })
    : [];
  return ranked[0]?.id ?? defenderLeft[0]!.id;
}
