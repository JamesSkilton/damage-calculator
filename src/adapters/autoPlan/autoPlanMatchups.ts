import { calculateBattleSpeed } from 'calc-runtime';
import type { BattlePlanRosterEntry } from 'domain/battlePlan';
import type { BattleCombatant } from 'domain/index';
import { getMovePriority } from '../movePriority';
import type {
  AutoPlanDecisionTraceEntry,
  AutoPlanInput,
  AutoPlanMatchupEstimate,
  FullAutoPlanInput,
} from './autoPlan.types';
import { cachedBattleCalcBreakdowns } from './autoPlanCache';
import {
  MAX_TURNS,
  lowestAttackerHp,
  type MatchupAnalysis,
} from './autoPlanCandidates';
import { expectedHpFromDistribution } from './autoPlanHp';
import {
  entryMoves,
  rankDefenderMoves,
  selectDefenderMoves,
  splitMoves,
  worstCaseMove,
} from './autoPlanMoves';
import { type BattleState } from './autoPlanState';
import { searchWithItem } from './autoPlanTactical';
import { recordDecision } from './autoPlanTrace';

interface QuickCounter {
  turns: number;
  lowestHp: number;
  move: string;
}

const quickCounterCache = new Map<string, QuickCounter | null>();

function findQuickCounter(input: AutoPlanInput): QuickCounter | undefined {
  const key = JSON.stringify(input);
  if (quickCounterCache.has(key))
    return quickCounterCache.get(key) ?? undefined;
  const { damaging } = splitMoves(
    input.generation,
    input.attackerMoves,
    input.defender.types,
  );
  let result: QuickCounter | undefined;
  for (const maxTurns of [1, 2]) {
    const candidate = searchWithItem(
      input,
      input.attacker.item,
      damaging,
      [],
      [],
      undefined,
      1,
      maxTurns,
    ).find((entry) => entry.outcome === 'guaranteed-ko');
    if (!candidate) continue;
    const lines = candidate.conditionalOutcomes ?? [candidate.line];
    const lowestHp = Math.min(
      ...lines.map((line) => lowestAttackerHp(line) ?? 0),
    );
    const move = candidate.conditionalPlan?.attackerMove;
    if (move && lowestHp > 0) {
      result = { turns: candidate.turns, lowestHp, move };
      break;
    }
  }
  if (quickCounterCache.size >= 2048) {
    const oldest = quickCounterCache.keys().next().value;
    if (oldest !== undefined) quickCounterCache.delete(oldest);
  }
  quickCounterCache.set(key, result ?? null);
  return result;
}

export function analyzeMatchups(
  input: FullAutoPlanInput,
  decisionTrace: AutoPlanDecisionTraceEntry[],
  useCurrentTypes = false,
  currentState?: BattleState,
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
          minDamage: breakdown.details?.possibleDamage[0] ?? 0,
          maxDamage: breakdown.details?.possibleDamage.at(-1) ?? 0,
        }))
        .sort(
          (a, b) => b.minDamage - a.minDamage || b.maxDamage - a.maxDamage,
        )[0];
      const maxDamage = Math.max(
        0,
        ...attackBreakdowns.map(
          (breakdown) => breakdown.details?.possibleDamage.at(-1) ?? 0,
        ),
      );
      const minDamage = bestAttack?.minDamage ?? 0;
      const attackDetails = attackBreakdowns[0]?.details;
      const defenderHp =
        defenderEntry.combatant.currentHp > 0
          ? defenderEntry.combatant.currentHp
          : (attackDetails?.defenderMaxHp ?? 0);
      const turnsToKo =
        minDamage > 0 ? Math.max(1, Math.ceil(defenderHp / minDamage)) : null;
      const rankedDefenderMoves = rankDefenderMoves({
        generation,
        ai: defenderEntry.combatant,
        player: attackerEntry.combatant,
        field: input.field,
        aiMoves: opponentMoves,
        playerMoves: moves,
        firstTurnOut:
          currentState?.defenderId === defenderEntry.id
            ? currentState.defenderFirstTurnOut
            : true,
        berry: 'no',
        useRunAndBunAi: input.useRunAndBunAi,
        useCurrentTypes,
        requireProbabilities:
          input.safety === 'no-death' && !!input.opponentMoves,
      });
      const attackerPriority = bestAttack?.move
        ? getMovePriority(generation, bestAttack.move.name)
        : 0;
      const estimateSafety =
        input.safety === 'crit-safe' ? 'crit-safe' : 'no-death';
      const responseMoves = selectDefenderMoves(
        rankedDefenderMoves,
        estimateSafety,
        input.safety === 'no-death' ? input.opponentMoves : undefined,
      );
      const responseRisks = responseMoves.map((move) => {
        const worstMove = worstCaseMove(generation, move, estimateSafety);
        const incomingMove =
          estimateSafety === 'crit-safe'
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
      const opponentDamage = Math.max(
        0,
        ...responseRisks.map((risk) => risk.damage),
      );
      const playerMovesFirst = worstResponse?.playerFirst ?? true;
      const currentHp =
        currentState?.hp.get(attackerEntry.id) ??
        input.initialPartyState?.[attackerEntry.id]?.hp.min ??
        (attackerEntry.combatant.currentHp > 0
          ? attackerEntry.combatant.currentHp
          : (attackDetails?.attackerMaxHp ?? 0));
      const initialState = input.initialPartyState?.[attackerEntry.id];
      const available =
        !currentState?.fainted.has(attackerEntry.id) &&
        (initialState?.maxHp === undefined || initialState.hp.max > 0);
      const hpLostToWorstResponse = worstResponse?.lostHp ?? 0;
      const quick = available
        ? findQuickCounter({
            generation,
            field: input.field,
            attacker: attackerEntry.combatant,
            defender: defenderEntry.combatant,
            attackerRoster: [attackerEntry],
            defenderRoster: [defenderEntry],
            attackerRosterId: attackerEntry.id,
            defenderRosterId: defenderEntry.id,
            attackerMoves: moves,
            defenderMoves: opponentMoves,
            useRunAndBunAi: input.useRunAndBunAi,
            safety: estimateSafety,
            opponentMoves:
              input.safety === 'no-death' ? input.opponentMoves : undefined,
            attackerFirstTurnOut:
              currentState?.attackerId === attackerEntry.id
                ? currentState.attackerFirstTurnOut
                : true,
            defenderFirstTurnOut:
              currentState?.defenderId === defenderEntry.id
                ? currentState.defenderFirstTurnOut
                : true,
            initialPartyState: currentState
              ? undefined
              : input.initialPartyState,
          })
        : undefined;
      const quickMove = quick && moves.find((move) => move.name === quick.move);
      const quickPriority = quickMove
        ? getMovePriority(generation, quickMove.name)
        : attackerPriority;
      const quickMovesFirst = responseMoves.every((move) => {
        const priority = getMovePriority(generation, move.name);
        return quickPriority !== priority
          ? quickPriority > priority
          : speedOf(attackerEntry.combatant, 'attacker') >
              speedOf(defenderEntry.combatant, 'defender');
      });
      const safe =
        available &&
        (Boolean(quick) ||
          (turnsToKo !== null &&
            turnsToKo > 2 &&
            hpLostToWorstResponse < currentHp));
      const estimate: MatchupAnalysis = {
        turnsToKo: quick?.turns ?? turnsToKo,
        safe,
        playerMovesFirst: quick ? quickMovesFirst : playerMovesFirst,
        bestMove: quick?.move ?? bestAttack?.move?.name,
        maxDamage,
        minDamage,
        opponentDamage,
        estimateMovesFirst: responseRisks.every((risk) => risk.playerFirst),
        attackerMaxHp: attackDetails?.attackerMaxHp ?? currentHp,
        defenderMaxHp: attackDetails?.defenderMaxHp ?? defenderHp,
        quickCounter: quick
          ? {
              turns: quick.turns,
              requiredHp: Math.max(1, currentHp - quick.lowestHp + 1),
              defenderHp,
            }
          : undefined,
      };
      matchupAnalyses.set(
        `${attackerEntry.id}\u0000${defenderEntry.id}`,
        estimate,
      );
      matchupMatrix[defenderEntry.id][attackerEntry.id] = {
        turnsToKo: estimate.turnsToKo,
        safe,
        playerMovesFirst: estimate.playerMovesFirst,
        bestMove: estimate.bestMove,
      };
      if (safe && estimate.turnsToKo !== null) answers.push(attackerEntry.id);
      recordDecision(
        decisionTrace,
        `matchup estimate vs ${defenderEntry.label}`,
        `${attackerEntry.label} (${attackerEntry.id})`,
        estimate.turnsToKo ?? Number.MAX_SAFE_INTEGER,
        quick?.lowestHp ?? Math.max(0, currentHp - hpLostToWorstResponse),
        safe ? 'considered' : 'rejected',
        quick
          ? `Simulated a safe knockout in at most ${quick.turns} turn${quick.turns === 1 ? '' : 's'}; ${estimate.playerMovesFirst ? 'moves first' : 'opponent may move first'}.`
          : safe
            ? `Estimated ${turnsToKo} turns to KO from minimum damage; longer lines need simulation.`
            : turnsToKo === null
              ? 'No damaging move was found.'
              : 'No safe short counter was verified; longer lines remain searchable.',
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
      if (!analysis || analysis.minDamage <= 0) return false;
      // An opponent that has not entered yet has no tracked HP; assume it arrives at full HP.
      const defenderHp =
        state.hp.get(defenderId) ??
        (defenderEntry.combatant.currentHp > 0
          ? defenderEntry.combatant.currentHp
          : analysis.defenderMaxHp);
      const turnsToKo = Math.max(1, Math.ceil(defenderHp / analysis.minDamage));
      const opponentTurns = Math.max(
        0,
        turnsToKo - (analysis.estimateMovesFirst ? 1 : 0),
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
      const switchDamage =
        state.attackerId !== entry.id && !state.fainted.has(state.attackerId)
          ? analysis.opponentDamage
          : 0;
      const hpAfterSwitch = playerHp - switchDamage;
      const quick = analysis.quickCounter;
      return (
        (quick !== undefined &&
          defenderHp <= quick.defenderHp &&
          hpAfterSwitch >= quick.requiredHp) ||
        (turnsToKo > 2 &&
          analysis.opponentDamage * opponentTurns < hpAfterSwitch)
      );
    })
    .map((entry) => entry.id);
}

export function counterQualityFor(
  input: Pick<
    FullAutoPlanInput,
    'attackerRoster' | 'defenderRoster' | 'initialPartyState'
  >,
  analysis: MatchupAnalysis,
  attackerId: string,
  defenderId: string,
  state: BattleState,
): number {
  const quick = analysis.quickCounter;
  if ((!quick && !analysis.safe) || state.fainted.has(attackerId)) return 0;
  const entry = input.attackerRoster.find((member) => member.id === attackerId);
  const defender = input.defenderRoster.find(
    (member) => member.id === defenderId,
  );
  if (!entry || !defender) return 0;
  const defenderHp =
    state.hp.get(defenderId) ??
    (defender.combatant.currentHp > 0
      ? defender.combatant.currentHp
      : analysis.defenderMaxHp);
  const hp =
    state.hp.get(attackerId) ??
    input.initialPartyState?.[attackerId]?.hp.min ??
    (entry.combatant.currentHp > 0
      ? entry.combatant.currentHp
      : analysis.attackerMaxHp);
  const switchDamage =
    state.attackerId !== attackerId && !state.fainted.has(state.attackerId)
      ? analysis.opponentDamage
      : 0;
  if (quick) {
    if (defenderHp > quick.defenderHp || hp - switchDamage < quick.requiredHp)
      return 0;
    return quick.turns === 1
      ? analysis.playerMovesFirst
        ? 5
        : 4
      : analysis.playerMovesFirst
        ? 3
        : 2;
  }
  if (analysis.minDamage <= 0) return 0;
  const turns = Math.ceil(defenderHp / analysis.minDamage);
  const opponentTurns = Math.max(
    0,
    turns - (analysis.estimateMovesFirst ? 1 : 0),
  );
  return turns > 2 &&
    hp - switchDamage > analysis.opponentDamage * opponentTurns
    ? 1
    : 0;
}
