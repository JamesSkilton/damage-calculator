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
import { hpDistributionFromRange } from './autoPlanHp';

export const MAX_PARTY_SIZE = 6;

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

export function usedBattlePartyIds(
  state: BattleState,
  carriedPartyIds: ReadonlySet<string>,
): Set<string> {
  const used = new Set(carriedPartyIds);
  used.add(state.leadId);
  for (const action of state.actions) {
    if (action.actor !== 'attacker') continue;
    if (action.type === 'switch') used.add(action.targetPokemonId);
    if (action.type === 'move' && action.pokemonId) used.add(action.pokemonId);
  }
  return used;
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
      types: last?.types[entry.id] ?? entry.combatant.types,
      item:
        last?.items[entry.id] === 'consumed'
          ? undefined
          : last && entry.id in last.heldItems
            ? last.heldItems[entry.id]
            : entry.combatant.item,
      abilityOn:
        entry.combatant.ability === 'Unburden' && last
          ? (last.unburdenActive[entry.id] ?? false)
          : entry.combatant.abilityOn,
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

export function continueBattleState(
  initial: BattleState,
  actions: readonly BattlePlanAction[],
  results: BattlePlanStepResult[],
  attackerRoster: readonly BattlePlanRosterEntry[],
): BattleState {
  const hp = new Map(initial.hp);
  const hpDistributions = new Map(initial.hpDistributions);
  const fainted = new Set(initial.fainted);
  let attackerId = initial.attackerId;
  let defenderId = initial.defenderId;
  let attackerFirstTurnOut = true;
  let defenderFirstTurnOut = true;
  for (const [index, action] of actions.entries()) {
    const result = results[index];
    if (result.error) {
      throw new Error(
        `Cannot continue after action ${index + 1}: ${result.error}`,
      );
    }
    if (
      action.type === 'switch' ||
      (action.type === 'move' && action.pokemonId)
    ) {
      const id =
        action.type === 'switch' ? action.targetPokemonId : action.pokemonId!;
      if (action.actor === 'attacker' && id !== attackerId) {
        attackerId = id;
        attackerFirstTurnOut = true;
      } else if (action.actor === 'defender' && id !== defenderId) {
        defenderId = id;
        defenderFirstTurnOut = true;
      }
    }
    for (const entry of attackerRoster) {
      if (fainted.has(entry.id)) hpDistributions.delete(entry.id);
    }
    if (action.type === 'end-turn' && !action.replacement) {
      attackerFirstTurnOut = false;
      defenderFirstTurnOut = false;
    }
    for (const [id, range, maxHp] of [
      [attackerId, result.attackerHp, result.maxHp.attacker],
      [defenderId, result.defenderHp, result.maxHp.defender],
    ] as const) {
      if (maxHp <= 0) continue;
      hp.set(id, range.max === 0 ? 0 : Math.max(1, range.min));
      if (range.max === 0) fainted.add(id);
      else if (
        action.type === 'state' &&
        action.hp !== undefined &&
        action.actor === (id === attackerId ? 'attacker' : 'defender')
      ) {
        fainted.delete(id);
      }
      if (attackerRoster.some((entry) => entry.id === id)) {
        hpDistributions.set(id, hpDistributionFromRange(range, maxHp));
      }
    }
  }
  return {
    ...initial,
    actions: [...actions],
    results,
    attackerId,
    defenderId,
    attackerFirstTurnOut,
    defenderFirstTurnOut,
    hp,
    hpDistributions,
    fainted,
    faintProbability:
      1 -
      [...hpDistributions.values()].reduce(
        (probability, distribution) =>
          probability * (1 - (distribution.get(0) ?? 0)),
        1,
      ),
  };
}

export function aliveBattleRoster(
  roster: readonly BattlePlanRosterEntry[],
  state: BattleState,
): BattlePlanRosterEntry[] {
  return roster.filter((entry) => !state.fainted.has(entry.id));
}

/** Party members that never fought carry an empty 0 HP record without a max HP; they are untouched, not fainted. */
export function withoutUntouchedPartyState(
  partyState: AutoPlanInput['initialPartyState'],
): AutoPlanInput['initialPartyState'] {
  if (!partyState) return partyState;
  return Object.fromEntries(
    Object.entries(partyState).filter(
      ([, member]) => member.maxHp !== undefined || member.hp.max > 0,
    ),
  );
}
