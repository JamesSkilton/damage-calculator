import { calculateBattleSpeed } from 'calc-runtime';
import type { BattlePlanRosterEntry } from 'domain/battlePlan';
import type { BattleCombatant } from 'domain/index';
import { getMovePriority } from '../movePriority';
import type {
  AutoPlanDecisionTraceEntry,
  AutoPlanMatchupEstimate,
  FullAutoPlanInput,
} from './autoPlan.types';
import { cachedBattleCalcBreakdowns } from './autoPlanCache';
import { MAX_TURNS, type MatchupAnalysis } from './autoPlanCandidates';
import { expectedHpFromDistribution } from './autoPlanHp';
import {
  entryMoves,
  rankDefenderMoves,
  selectDefenderMoves,
  worstCaseMove,
} from './autoPlanMoves';
import { type BattleState } from './autoPlanState';
import { recordDecision } from './autoPlanTrace';

export function analyzeMatchups(
  input: FullAutoPlanInput,
  decisionTrace: AutoPlanDecisionTraceEntry[],
  useCurrentTypes = false,
) {
  const { generation } = input;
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
        attackerTypes: useCurrentTypes
          ? attackerEntry.combatant.types
          : undefined,
        defenderTypes: useCurrentTypes
          ? defenderEntry.combatant.types
          : undefined,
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
        useCurrentTypes,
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
            attackerTypes: useCurrentTypes
              ? defenderEntry.combatant.types
              : undefined,
            defenderTypes: useCurrentTypes
              ? attackerEntry.combatant.types
              : undefined,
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

  return {
    matchupAnalyses,
    matchupMatrix,
    answerSets,
    bossOpponent,
    answerSetsOutput,
  };
}

export function safeAnswersFor(
  input: FullAutoPlanInput,
  matchupAnalyses: ReadonlyMap<string, MatchupAnalysis>,
  defenderId: string,
  state: BattleState,
): string[] {
  const findEntry = (roster: readonly BattlePlanRosterEntry[], id: string) =>
    roster.find((entry) => entry.id === id);

  const defenderEntry = findEntry(input.defenderRoster, defenderId);
  if (!defenderEntry) return [];
  return input.attackerRoster
    .filter((entry) => !state.fainted.has(entry.id))
    .filter((entry) => {
      const analysis = matchupAnalyses.get(`${entry.id}\u0000${defenderId}`);
      if (!analysis || analysis.maxDamage <= 0) return false;
      // An opponent that has not entered yet has no tracked HP; assume it arrives at full HP.
      const defenderHp =
        state.hp.get(defenderId) ??
        (defenderEntry.combatant.currentHp > 0
          ? defenderEntry.combatant.currentHp
          : analysis.defenderMaxHp);
      const turnsToKo = Math.max(1, Math.ceil(defenderHp / analysis.maxDamage));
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
          ? expectedHpFromDistribution(
              state.hpDistributions.get(entry.id),
              fallbackHp,
            )
          : fallbackHp;
      return analysis.opponentDamage * opponentTurns < playerHp;
    })
    .map((entry) => entry.id);
}
