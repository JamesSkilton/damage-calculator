import type { BattleField } from 'domain/index';
import type {
  BattlePlanPartyState,
  BattlePlanRosterEntry,
} from 'domain/battlePlan';
import { compareCosts } from './autoPlanCandidates';
import type { BattleCost, MatchupAnalysis } from './autoPlanCandidates';
import type {
  AutoPlanBeamPruning,
  AutoPlanBeamState,
  AutoPlanHpDistribution,
  FullAutoPlanInput,
} from './autoPlan.types';
import {
  aliveBattleRoster,
  MAX_PARTY_SIZE,
  usedBattlePartyIds,
  type BattleState,
} from './autoPlanState';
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
  carriedPartyIds: ReadonlySet<string>;
}

interface BattleStateScorerOptions {
  beamWidth: number;
  input: Pick<
    FullAutoPlanInput,
    'attackerRoster' | 'defenderRoster' | 'initialPartyState' | 'safety'
  >;
  initialHpDistribution: ReadonlyMap<string, AutoPlanHpDistribution>;
  matchupAnalyses: ReadonlyMap<string, MatchupAnalysis>;
  safeAnswersFor: (defenderId: string, state: BattleState) => readonly string[];
  carriedPartyIds: ReadonlySet<string>;
  allowPartyAdditions: boolean;
}

interface BattleStateRejection {
  cause: AutoPlanBeamPruning['cause'];
  comparison?: BattleState;
  capacity?: AutoPlanBeamPruning['capacity'];
}

export function createBattleStateScorer({
  beamWidth,
  input,
  initialHpDistribution,
  matchupAnalyses,
  safeAnswersFor,
  carriedPartyIds,
  allowPartyAdditions,
}: BattleStateScorerOptions): {
  stateCost: (state: BattleState) => BattleCost;
  compareStates: (a: BattleState, b: BattleState) => number;
  describeState: (state: BattleState) => AutoPlanBeamState;
} {
  const cache = new WeakMap<
    BattleState,
    {
      cost: BattleCost;
      estimatedPartyIds: string[];
      counterCoverage: AutoPlanBeamState['counterCoverage'];
    }
  >();
  const scoreState = (state: BattleState) => {
    const cached = cache.get(state);
    if (cached) return cached;
    const partyFaints = input.attackerRoster.reduce(
      (count, entry) => count + (state.fainted.has(entry.id) ? 1 : 0),
      0,
    );
    const remainingOpponents = aliveBattleRoster(input.defenderRoster, state);
    let weightedHpLost = 0;
    const safeAnswers = new Map(
      remainingOpponents.map((entry) => [
        entry.id,
        safeAnswersFor(entry.id, state),
      ]),
    );
    const qualities = new Map<string, number>();
    for (const defenderEntry of remainingOpponents) {
      for (const attackerId of safeAnswers.get(defenderEntry.id) ?? []) {
        const analysis = matchupAnalyses.get(
          `${attackerId}\u0000${defenderEntry.id}`,
        );
        if (!analysis) continue;
        qualities.set(
          `${attackerId}\u0000${defenderEntry.id}`,
          Math.max(
            1,
            counterQualityFor(
              input,
              analysis,
              attackerId,
              defenderEntry.id,
              state,
            ),
          ),
        );
      }
    }
    const coverageFor = (party: ReadonlySet<string>) => {
      const coverage: AutoPlanBeamState['counterCoverage'] = [];
      let uncoveredOpponents = 0;
      let primaryQualityLoss = 0;
      let missingBackups = 0;
      let backupQualityLoss = 0;
      for (const defender of remainingOpponents) {
        const answers = [...party]
          .map((attackerId) => ({
            attackerId,
            quality: qualities.get(`${attackerId}\u0000${defender.id}`) ?? 0,
          }))
          .filter((answer) => answer.quality > 0)
          .sort((a, b) => b.quality - a.quality);
        const [primary, backup] = answers;
        if (primary) primaryQualityLoss += 5 - primary.quality;
        else uncoveredOpponents++;
        if (backup) backupQualityLoss += 5 - backup.quality;
        else missingBackups++;
        coverage.push({ defenderId: defender.id, primary, backup });
      }
      return {
        coverage,
        cost: [
          uncoveredOpponents,
          primaryQualityLoss,
          missingBackups,
          backupQualityLoss,
        ] as const,
      };
    };
    const party = usedBattlePartyIds(state, carriedPartyIds);
    const candidates = allowPartyAdditions
      ? input.attackerRoster.filter(
          (entry) => !party.has(entry.id) && !state.fainted.has(entry.id),
        )
      : [];
    while (party.size < MAX_PARTY_SIZE && candidates.length) {
      let bestIndex = 0;
      let bestCost: readonly number[] | undefined;
      for (const [index, entry] of candidates.entries()) {
        const candidateCost = coverageFor(new Set([...party, entry.id])).cost;
        if (!bestCost || compareCosts(candidateCost, bestCost) < 0) {
          bestCost = candidateCost;
          bestIndex = index;
        }
      }
      party.add(candidates.splice(bestIndex, 1)[0].id);
    }
    const { coverage: counterCoverage, cost: coverageCost } =
      coverageFor(party);
    for (const entry of input.attackerRoster) {
      if (!party.has(entry.id)) continue;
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
        const answers = (safeAnswers.get(defenderEntry.id) ?? []).filter((id) =>
          party.has(id),
        );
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
    const cost: BattleCost = [
      partyFaints,
      // Sub-percent risks (a double critical hit, for example) are ties, so structural costs decide.
      Math.round(state.faintProbability * 100) / 100,
      ...coverageCost,
      resourcesSpent,
      weightedHpLost,
      turns,
    ];
    const result = { cost, estimatedPartyIds: [...party], counterCoverage };
    cache.set(state, result);
    return result;
  };
  const stateCost = (state: BattleState) => scoreState(state).cost;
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
  const describeState = (state: BattleState): AutoPlanBeamState => {
    const [
      partyFaints,
      faintProbability,
      uncoveredOpponents,
      primaryQualityLoss,
      missingBackups,
      backupQualityLoss,
      resourcesSpent,
      weightedHpLost,
      turns,
    ] = stateCost(state);
    const { estimatedPartyIds, counterCoverage } = scoreState(state);
    return {
      leadId: state.leadId,
      attackerId: state.attackerId,
      defenderId: state.defenderId,
      won: aliveBattleRoster(input.defenderRoster, state).length === 0,
      finished: state.finished,
      cost: {
        partyFaints,
        faintProbability,
        uncoveredOpponents,
        primaryQualityLoss,
        missingBackups,
        backupQualityLoss,
        resourcesSpent,
        weightedHpLost,
        turns,
      },
      remainingTurnsHeuristic: remainingTurnsHeuristic(state),
      estimatedPartyIds,
      counterCoverage,
    };
  };
  return { stateCost, compareStates, describeState };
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
  carriedPartyIds,
}: BattleStateRetainerOptions): (candidates: readonly BattleState[]) => {
  retained: BattleState[];
  rejected: Map<BattleState, BattleStateRejection>;
} {
  const stateKey = (state: BattleState) => {
    const last = state.results.at(-1);
    return JSON.stringify({
      leadId: state.leadId,
      attackerId: state.attackerId,
      defenderId: state.defenderId,
      usedPartyIds: [...usedBattlePartyIds(state, carriedPartyIds)].sort(),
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
      usedPartyIds: [...usedBattlePartyIds(state, carriedPartyIds)].sort(),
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
    const rejected = new Map<BattleState, BattleStateRejection>();
    const unique = new Map<string, BattleState>();
    for (const candidate of candidates) {
      const key = stateKey(candidate);
      const previous = unique.get(key);
      if (!previous || compareStates(candidate, previous) < 0) {
        if (previous)
          rejected.set(previous, { cause: 'duplicate', comparison: candidate });
        unique.set(key, candidate);
      } else {
        rejected.set(candidate, { cause: 'duplicate', comparison: previous });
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
        if (previous && compareStates(previous, candidate) <= 0) {
          rejected.set(candidate, {
            cause: 'previously-seen',
            comparison: previous,
          });
          return false;
        }
        const structuralKey = stateDominanceKey(candidate);
        const priorStates = [
          ...(dominanceTable.get(structuralKey) ?? []),
          ...retainedForDominance.filter(
            (state) => stateDominanceKey(state) === structuralKey,
          ),
        ];
        const dominatingState = priorStates.find((state) =>
          dominates(state, candidate),
        );
        if (dominatingState) {
          rejected.set(candidate, {
            cause: 'dominated',
            comparison: dominatingState,
          });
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
    const retainedStates = new Set(retained);
    const ranks = new Map(ranked.map((state, index) => [state, index + 1]));
    const retainedRanks = retained.map((state) => ({
      rank: ranks.get(state)!,
      leadId: state.leadId,
      attackerId: state.attackerId,
      defenderId: state.defenderId,
    }));
    for (const [index, candidate] of ranked.entries()) {
      if (!retainedStates.has(candidate)) {
        rejected.set(candidate, {
          cause: 'beam-capacity',
          comparison: retained[0],
          capacity: { candidateRank: index + 1, retained: retainedRanks },
        });
      }
    }
    return { retained, rejected };
  };
}
