import type {
  BattlePlanActor,
  BattlePlanHealing,
  BattlePlanHpRange,
  BattlePlanInput,
  BattlePlanRosterEntry,
} from 'domain/battlePlan';
import type { BattleCombatant } from 'domain/combatant';
import type { BattleStatBoosts, BattleStatusName } from 'domain/shared';
import { canEatBerry } from '../berries';
import { Generations } from 'calc-runtime/core/data';
import { toID } from 'calc-runtime/core/util';
import { createBattlePlanStatEffects } from './battlePlanStatEffects';
import { createHpRange, type BattlePlanTrap } from './battlePlanShared';
import type { BattlePlanMove } from 'domain/battlePlan';

export function createBattlePlanState({
  generation,
  attacker,
  defender,
  field,
  attackerRoster = [],
  defenderRoster = [],
  attackerRosterId,
  defenderRosterId,
  initialPartyState,
}: BattlePlanInput) {
  const rosters: Record<'attacker' | 'defender', BattlePlanRosterEntry[]> = {
    attacker:
      attackerRoster.length > 0
        ? [...attackerRoster]
        : [
            {
              id: 'initial-attacker',
              label: attacker.name || attacker.species,
              source: 'current',
              combatant: attacker,
              moves: [],
            },
          ],
    defender:
      defenderRoster.length > 0
        ? [...defenderRoster]
        : [
            {
              id: 'initial-defender',
              label: defender.name || defender.species,
              source: 'current',
              combatant: defender,
              moves: [],
            },
          ],
  };
  if (initialPartyState) {
    rosters.attacker = rosters.attacker.map((entry) => {
      const state = initialPartyState[entry.id];
      if (!state) return entry;
      if (state.item !== entry.combatant.item && state.item !== undefined) {
        throw new Error(
          `Held item changed for ${entry.label} between battles.`,
        );
      }
      return {
        ...entry,
        combatant: {
          ...entry.combatant,
          boosts: { hp: 0, atk: 0, def: 0, spa: 0, spd: 0, spe: 0 },
          abilityOn:
            entry.combatant.ability === 'Unburden'
              ? false
              : entry.combatant.abilityOn,
        },
      };
    });
  }
  const activeIds = {
    attacker: attackerRosterId ?? rosters.attacker[0].id,
    defender: defenderRosterId ?? rosters.defender[0].id,
  };
  const hpById = new Map<string, BattlePlanHpRange>();
  const consumedItems = new Set<string>();
  const itemsById = new Map(
    [...rosters.attacker, ...rosters.defender].map((entry) => [
      entry.id,
      entry.combatant.item,
    ]),
  );
  // Items eaten on some damage rolls but not all of them.
  const maybeConsumedItems = new Set<string>();
  // Keep the still-held outcomes separate so a previous heal cannot trigger again.
  const unconsumedHp = new Map<
    string,
    { alive?: BattlePlanHpRange; fainted: boolean }
  >();
  const flinchedIds = new Set<string>();
  const chargingMoves = new Map<string, { move: BattlePlanMove; turn: number; spaBoost?: number }>();
  let turn = 0;
  const traps = new Map<string, BattlePlanTrap>();
  const clearTrapsOnSwitch = (id: string) => {
    traps.delete(id);
    for (const [targetId, trap] of traps) {
      if (trap.sourceId === id) traps.delete(targetId);
    }
  };
  const eatenBerries = new Set<string>();
  const maybeEatenBerries = new Set<string>();
  const recyclableItems = new Map<string, string>();
  const items = Generations.get(generation)?.items;
  const unburdenActive = new Set(
    [...rosters.attacker, ...rosters.defender]
      .filter(
        (entry) =>
          (entry.id === activeIds.attacker ||
            entry.id === activeIds.defender) &&
          entry.combatant.ability === 'Unburden' &&
          entry.combatant.abilityOn,
      )
      .map((entry) => entry.id),
  );
  let stepEvents: string[] = [];
  const stepHealing: BattlePlanHealing[] = [];
  const maxHpById = new Map<string, number>();
  for (const side of ['attacker', 'defender'] as const) {
    for (const entry of rosters[side]) {
      const state =
        side === 'attacker' ? initialPartyState?.[entry.id] : undefined;
      hpById.set(
        entry.id,
        state?.hp ??
          createHpRange(entry.combatant.currentHp, entry.combatant.currentHp),
      );
      if (state?.maxHp !== undefined) maxHpById.set(entry.id, state.maxHp);
      if (state?.itemState === 'consumed') consumedItems.add(entry.id);
      if (state?.itemState === 'maybe-consumed')
        maybeConsumedItems.add(entry.id);
      if (state?.unconsumedHp) unconsumedHp.set(entry.id, state.unconsumedHp);
    }
  }
  const getActiveEntry = (actor: 'attacker' | 'defender') =>
    rosters[actor].find((entry) => entry.id === activeIds[actor]);
  const getHp = (entry: BattlePlanRosterEntry) =>
    hpById.get(entry.id) ??
    createHpRange(entry.combatant.currentHp, entry.combatant.currentHp);
  const updateUnconsumedHp = (
    entry: BattlePlanRosterEntry,
    update: (hp: BattlePlanHpRange) => BattlePlanHpRange,
  ) => {
    const state = unconsumedHp.get(entry.id);
    if (!state?.alive) return;
    const next = update(state.alive);
    unconsumedHp.set(entry.id, {
      alive:
        next.max > 0
          ? createHpRange(Math.max(1, next.min), next.max)
          : undefined,
      fainted: state.fainted || next.min === 0,
    });
  };

  const attackerHp = getHp(getActiveEntry('attacker')!);
  const defenderHp = getHp(getActiveEntry('defender')!);
  const cumulativeDamage = createHpRange(0, 0);

  let currentField = field;
  const statusById = new Map<string, BattleStatusName | undefined>();
  const toxicCounterById = new Map<string, number>();
  const typesById = new Map<string, BattleCombatant['types']>();
  const typeOverridesById = new Map<string, BattleCombatant['types']>();
  for (const side of ['attacker', 'defender'] as const) {
    for (const entry of rosters[side]) {
      const state =
        side === 'attacker' ? initialPartyState?.[entry.id] : undefined;
      statusById.set(entry.id, state ? state.status : entry.combatant.status);
      toxicCounterById.set(entry.id, state ? 0 : entry.combatant.toxicCounter);
      typesById.set(entry.id, entry.combatant.types);
    }
  }

  const boostsById = new Map<string, BattleStatBoosts>();
  for (const entry of [...rosters.attacker, ...rosters.defender]) {
    boostsById.set(entry.id, { ...entry.combatant.boosts });
  }
  const getBoosts = (entry: BattlePlanRosterEntry) =>
    boostsById.get(entry.id) ?? entry.combatant.boosts;
  const getTypes = (entry: BattlePlanRosterEntry) =>
    typesById.get(entry.id) ?? entry.combatant.types;

  const heldItem = (entry: BattlePlanRosterEntry) =>
    consumedItems.has(entry.id) ? undefined : itemsById.get(entry.id);
  const isBerry = (item: string | undefined) =>
    Boolean(item && items?.get(toID(item))?.isBerry);
  const sideOf = (entry: BattlePlanRosterEntry): BattlePlanActor =>
    rosters.attacker.some((candidate) => candidate.id === entry.id)
      ? 'attacker'
      : 'defender';
  const canEat = (entry: BattlePlanRosterEntry) => {
    const opponent = getActiveEntry(
      sideOf(entry) === 'attacker' ? 'defender' : 'attacker',
    );
    return canEatBerry(entry.combatant.ability, opponent?.combatant.ability);
  };
  const markConsumed = (
    entry: BattlePlanRosterEntry,
    certain: boolean,
    eater: BattlePlanRosterEntry | null = entry,
    eaterCertain = certain,
  ) => {
    const item = heldItem(entry);
    if (item) recyclableItems.set(entry.id, item);
    if (item && isBerry(item) && eater) {
      if (eaterCertain) {
        eatenBerries.add(eater.id);
        maybeEatenBerries.delete(eater.id);
      } else if (!eatenBerries.has(eater.id)) {
        maybeEatenBerries.add(eater.id);
      }
    }
    if (certain) {
      consumedItems.add(entry.id);
      maybeConsumedItems.delete(entry.id);
      unconsumedHp.delete(entry.id);
      if (entry.combatant.ability === 'Unburden') {
        unburdenActive.add(entry.id);
        stepEvents.push(`${entry.label}: Unburden activated`);
      }
    } else if (!consumedItems.has(entry.id)) {
      maybeConsumedItems.add(entry.id);
    }
  };
  const { boostStat, applyMoveStatDrop, effectiveAbility, applyIntimidate } =
    createBattlePlanStatEffects({
      generation,
      getField: () => currentField,
      getEvents: () => stepEvents,
      boostsById,
      maxHpById,
      getBoosts,
      getHp,
      heldItem,
      markConsumed,
    });
  applyIntimidate(getActiveEntry('attacker')!, getActiveEntry('defender')!);
  applyIntimidate(getActiveEntry('defender')!, getActiveEntry('attacker')!);

  /** Combatant as the damage calc should see it right now (status, stat stages, consumed item). */
  const liveCombatant = (
    entry: BattlePlanRosterEntry,
    hp: BattlePlanHpRange,
  ) => ({
    ...entry.combatant,
    item: heldItem(entry),
    types: getTypes(entry),
    abilityOn:
      entry.combatant.ability === 'Unburden'
        ? unburdenActive.has(entry.id)
        : entry.combatant.abilityOn,
    status: statusById.get(entry.id),
    boosts: getBoosts(entry),
    currentHp: hp.max,
  });

  return {
    generation,
    rosters,
    activeIds,
    hpById,
    maxHpById,
    consumedItems,
    itemsById,
    maybeConsumedItems,
    unconsumedHp,
    flinchedIds,
    chargingMoves,
    get turn() {
      return turn;
    },
    nextTurn() {
      turn++;
    },
    traps,
    clearTrapsOnSwitch,
    eatenBerries,
    maybeEatenBerries,
    recyclableItems,
    unburdenActive,
    statusById,
    toxicCounterById,
    typesById,
    typeOverridesById,
    boostsById,
    getActiveEntry,
    getHp,
    updateUnconsumedHp,
    getBoosts,
    getTypes,
    heldItem,
    isBerry,
    canEat,
    markConsumed,
    boostStat,
    applyMoveStatDrop,
    effectiveAbility,
    applyIntimidate,
    liveCombatant,
    attackerHp,
    defenderHp,
    cumulativeDamage,
    get currentField() {
      return currentField;
    },
    set currentField(value: BattlePlanInput['field']) {
      currentField = value;
    },
    get stepEvents() {
      return stepEvents;
    },
    set stepEvents(value: string[]) {
      stepEvents = value;
    },
    stepHealing,
  };
}

export type BattlePlanState = ReturnType<typeof createBattlePlanState>;
