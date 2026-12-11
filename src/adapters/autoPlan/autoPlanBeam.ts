import type { BattleField } from 'domain/index';
import type {
  BattlePlanPartyState,
  BattlePlanRosterEntry,
} from 'domain/battlePlan';
import { compareCosts } from './autoPlanCandidates';
import type { BattleCost, MatchupAnalysis } from './autoPlanCandidates';
import type {
  AutoPlanHpDistribution,
  FullAutoPlanInput,
} from './autoPlan.types';
import { aliveBattleRoster, type BattleState } from './autoPlanState';
import { expectedHpFromDistribution } from './autoPlanHp';
import { counterQualityFor } from './autoPlanMatchups';

interface BattleStateRetainerOptions {
  beamWidth: number;
  field: BattleField;
  attackerRoster: readonly BattlePlanRosterEntry[];
  defenderRoster: readonly BattlePlanRosterEntry[];
  initialPartyState?: BattlePlanPartyState;
  matchupAnalyses: ReadonlyMap<string, MatchupAnalysis>;
  stateCost: (state: BattleState) => BattleCost;
  compareStates: (a: BattleState, b: BattleState) => number;
}

interface BattleStateScorerOptions {
  beamWidth: number;
  input: Pick<
    FullAutoPlanInput,
    'attackerRoster' | 'defenderRoster' | 'initialPartyState' | 'safety'
  >;
  initialHpDistribution: ReadonlyMap<string, AutoPlanHpDistribution>;
  matchupAnalyses: ReadonlyMap<string, MatchupAnalysis>;
  answerSets: ReadonlyMap<string, readonly string[]>;
  safeAnswersFor: (defenderId: string, state: BattleState) => readonly string[];
}

export function createBattleStateScorer({
  beamWidth,
  input,
  initialHpDistribution,
  matchupAnalyses,
  answerSets,
  safeAnswersFor,
}: BattleStateScorerOptions): {
  stateCost: (state: BattleState) => BattleCost;
  compareStates: (a: BattleState, b: BattleState) => number;
} {
  const stateCost = (state: BattleState): BattleCost => {
    const partyFaints = input.attackerRoster.reduce(
      (count, entry) => count + (state.fainted.has(entry.id) ? 1 : 0),
      0,
    );
    const remainingOpponents = aliveBattleRoster(input.defenderRoster, state);
    let answerSetLoss = 0;
    let counterQualityLoss = 0;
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
      for (const attackerEntry of input.attackerRoster) {
        const analysis = matchupAnalyses.get(
          `${attackerEntry.id}\u0000${defenderEntry.id}`,
        );
        if (!analysis?.safe) continue;
        const initialQuality = !analysis.quickCounter
          ? 1
          : analysis.quickCounter.turns === 1
            ? analysis.playerMovesFirst
              ? 5
              : 4
            : analysis.playerMovesFirst
              ? 3
              : 2;
        counterQualityLoss +=
          initialQuality -
          counterQualityFor(
            input,
            analysis,
            attackerEntry.id,
            defenderEntry.id,
            state,
          );
      }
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
      const initialHp = expectedHpFromDistribution(
        initialHpDistribution.get(entry.id),
        input.initialPartyState?.[entry.id]?.hp.min ??
          (entry.combatant.currentHp > 0 ? entry.combatant.currentHp : maxHp),
      );
      const currentHp = expectedHpFromDistribution(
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
      // Sub-percent risks (a double critical hit, for example) are ties, so structural costs decide.
      Math.round(state.faintProbability * 100) / 100,
      counterQualityLoss,
      answerSetLoss,
      resourcesSpent,
      weightedHpLost,
      turns,
    ];
  };
  const remainingTurnsHeuristic = (state: BattleState) =>
    aliveBattleRoster(input.defenderRoster, state).reduce(
      (total, defenderEntry) => {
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
      },
      0,
    );
  const compareStates = (a: BattleState, b: BattleState) => {
    const aWon = aliveBattleRoster(input.defenderRoster, a).length === 0;
    const bWon = aliveBattleRoster(input.defenderRoster, b).length === 0;
    if (aWon !== bWon) return aWon ? -1 : 1;
    if (a.finished !== b.finished) return a.finished ? 1 : -1;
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
    return 0;
  };
  return { stateCost, compareStates };
}

export function createBattleStateRetainer({
  beamWidth,
  field,
  attackerRoster,
  defenderRoster,
  initialPartyState,
  matchupAnalyses,
  stateCost,
  compareStates,
}: BattleStateRetainerOptions): (
  candidates: readonly BattleState[],
) => BattleState[] {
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
      heldItems: last?.heldItems,
      eatenBerries: last?.eatenBerries,
      unburdenActive: last?.unburdenActive,
      boosts: last?.boosts,
      types: last?.types,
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
      heldItems: last?.heldItems,
      eatenBerries: last?.eatenBerries,
      unburdenActive: last?.unburdenActive,
      boosts: last?.boosts,
      types: last?.types,
      field: last?.field ?? field,
      attackerFirstTurnOut: state.attackerFirstTurnOut,
      defenderFirstTurnOut: state.defenderFirstTurnOut,
      outcome: state.outcome,
      finished: state.finished,
    });
  };
  const stateHp = (entry: BattlePlanRosterEntry, state: BattleState) => {
    const carriedHp = initialPartyState?.[entry.id]?.hp.min;
    if (state.hp.has(entry.id)) return state.hp.get(entry.id)!;
    if (carriedHp !== undefined) return carriedHp;
    if (entry.combatant.currentHp > 0) return entry.combatant.currentHp;
    const analysis = defenderRoster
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
    const partyHpNoWorse = attackerRoster.every((entry) =>
      stochasticallyNoWorse(
        partyHpDistribution(entry, a),
        partyHpDistribution(entry, b),
      ),
    );
    const opponentHpNoWorse = defenderRoster.every((entry) => {
      const aHp = a.hp.get(entry.id) ?? entry.combatant.currentHp;
      const bHp = b.hp.get(entry.id) ?? entry.combatant.currentHp;
      return aHp <= bHp;
    });
    return partyHpNoWorse && opponentHpNoWorse;
  };
  const transpositionTable = new Map<string, BattleState>();
  const dominanceTable = new Map<string, BattleState[]>();

  return (candidates) => {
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
        if (aliveBattleRoster(defenderRoster, candidate).length === 0)
          return true;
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
    // Lead diversity may use at most half the beam so alternate lines of one lead stay open.
    const leadSlots = Math.max(1, Math.ceil(beamWidth / 2));
    for (const candidate of ranked) {
      if (leads.has(candidate.leadId)) continue;
      retained.push(candidate);
      retainedSet.add(candidate);
      leads.add(candidate.leadId);
      if (retained.length === leadSlots) break;
    }
    const matchups = new Set(
      retained.map(
        (state) =>
          `${state.leadId}\u0000${state.attackerId}\u0000${state.defenderId}`,
      ),
    );
    if (beamWidth > 1) {
      for (const candidate of ranked) {
        if (retained.length === beamWidth) break;
        const key = `${candidate.leadId}\u0000${candidate.attackerId}\u0000${candidate.defenderId}`;
        if (retainedSet.has(candidate) || matchups.has(key)) continue;
        retained.push(candidate);
        retainedSet.add(candidate);
        matchups.add(key);
      }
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
}
