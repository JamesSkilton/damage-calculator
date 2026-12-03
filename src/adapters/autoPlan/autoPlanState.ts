import type {
  BattlePlanAction,
  BattlePlanRosterEntry,
  BattlePlanStepResult,
} from 'domain/battlePlan';
import type {
  AutoPlanConditionalPlan,
  AutoPlanHpDistribution,
  AutoPlanInput,
  AutoPlanOutcome,
} from './autoPlan.types';

export interface BattleState {
  actions: BattlePlanAction[];
  results: BattlePlanStepResult[];
  leadId: string;
  attackerId: string;
  defenderId: string;
  attackerFirstTurnOut: boolean;
  defenderFirstTurnOut: boolean;
  /** Last known HP per roster id; absent means untouched. */
  hp: ReadonlyMap<string, number>;
  /** Probability distribution of each party member's HP. */
  hpDistributions: ReadonlyMap<string, AutoPlanHpDistribution>;
  fainted: ReadonlySet<string>;
  faintProbability: number;
  outcome: AutoPlanOutcome;
  notes: string[];
  finished: boolean;
  conditionalPlan?: AutoPlanConditionalPlan;
}

export function advanceBattleState(
  previous: BattleState,
  added: BattlePlanAction[],
  simulate: (
    actions: BattlePlanAction[],
    leadId: string,
  ) => BattlePlanStepResult[],
  attackerId = previous.attackerId,
  defenderId = previous.defenderId,
): BattleState {
  const actions = [...previous.actions, ...added];
  const results = simulate(actions, previous.leadId);
  const last = results.at(-1);
  const hp = new Map(previous.hp);
  const hpDistributions = new Map(previous.hpDistributions);
  const fainted = new Set(previous.fainted);
  if (last) {
    if (last.attackerHp.max === 0) fainted.add(attackerId);
    else hp.set(attackerId, Math.max(1, last.attackerHp.min));
    if (last.defenderHp.max === 0) fainted.add(defenderId);
    else hp.set(defenderId, Math.max(1, last.defenderHp.max));
  }
  const defenderSwitchedIn = added.some(
    (action) => action.actor === 'defender' && action.type === 'switch',
  );
  const attackerSwitchedIn = added.some(
    (action) => action.actor === 'attacker' && action.type === 'switch',
  );
  const turnEnded = added.some(
    (action) => action.type === 'end-turn' && !action.replacement,
  );
  return {
    actions,
    results,
    leadId: previous.leadId,
    attackerId,
    defenderId,
    attackerFirstTurnOut: attackerSwitchedIn
      ? true
      : turnEnded
        ? false
        : previous.attackerFirstTurnOut,
    defenderFirstTurnOut: defenderSwitchedIn
      ? true
      : turnEnded
        ? false
        : previous.defenderFirstTurnOut,
    hp,
    hpDistributions,
    fainted,
    faintProbability: previous.faintProbability,
    outcome: previous.outcome,
    notes: previous.notes,
    finished: previous.finished,
    conditionalPlan: previous.conditionalPlan,
  };
}

export function snapshotBattleRosterEntry(
  entry: BattlePlanRosterEntry,
  state: BattleState,
  input: Pick<AutoPlanInput, 'safety' | 'initialPartyState'>,
): BattlePlanRosterEntry {
  const last = state.results.at(-1);
  const distribution = state.hpDistributions.get(entry.id);
  const expectedHp = distribution
    ? [...distribution].reduce(
        (sum, [hp, probability]) => sum + hp * probability,
        0,
      )
    : undefined;
  return {
    ...entry,
    combatant: {
      ...entry.combatant,
      currentHp:
        input.safety === 'any' && expectedHp !== undefined
          ? Math.max(1, Math.round(expectedHp))
          : (state.hp.get(entry.id) ?? entry.combatant.currentHp),
      status:
        last && entry.id in last.statuses
          ? last.statuses[entry.id]
          : (input.initialPartyState?.[entry.id]?.status ??
            entry.combatant.status),
      boosts: last?.boosts[entry.id] ?? entry.combatant.boosts,
      item:
        last?.items[entry.id] === 'consumed' ? undefined : entry.combatant.item,
    },
  };
}

export function createInitialBattleState(
  input: Pick<AutoPlanInput, 'initialPartyState' | 'defenderRosterId'>,
  leadId: string,
  initialHpDistribution: ReadonlyMap<string, AutoPlanHpDistribution>,
): BattleState {
  return {
    actions: [],
    results: [],
    leadId,
    attackerId: leadId,
    defenderId: input.defenderRosterId,
    attackerFirstTurnOut: true,
    defenderFirstTurnOut: true,
    hp: new Map(
      Object.entries(input.initialPartyState ?? {}).map(([id, member]) => [
        id,
        member.maxHp !== undefined && member.hp.max === 0
          ? 0
          : Math.max(1, member.hp.min),
      ]),
    ),
    hpDistributions: new Map(initialHpDistribution),
    fainted: new Set(
      Object.entries(input.initialPartyState ?? {})
        .filter(
          ([, member]) => member.maxHp !== undefined && member.hp.max === 0,
        )
        .map(([id]) => id),
    ),
    faintProbability: 0,
    outcome: 'guaranteed-ko',
    notes: [],
    finished: false,
  };
}

export function aliveBattleRoster(
  roster: readonly BattlePlanRosterEntry[],
  state: BattleState,
): BattlePlanRosterEntry[] {
  return roster.filter((entry) => !state.fainted.has(entry.id));
}
