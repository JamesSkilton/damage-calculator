import type {
  BattlePlanActor,
  BattlePlanHpRange,
  BattlePlanInput,
  BattlePlanRosterEntry,
  BattlePlanStateAction,
} from 'domain/battlePlan';
import type { BattleStatBoosts, BattleStatusName } from 'domain/shared';
import { calculateEndOfTurnResidual } from 'calc-runtime';
import { createHpRange, type ResolvedBattlePlanStep } from './battlePlanShared';

interface StateActionContext {
  action: BattlePlanStateAction;
  activeEntry: BattlePlanRosterEntry;
  generation: BattlePlanInput['generation'];
  currentField: BattlePlanInput['field'];
  setField: (field: BattlePlanInput['field']) => void;
  cumulativeDamage: BattlePlanHpRange;
  attackerHp: BattlePlanHpRange;
  defenderHp: BattlePlanHpRange;
  rosters: Record<BattlePlanActor, BattlePlanRosterEntry[]>;
  itemsById: Map<string, string | undefined>;
  consumedItems: Set<string>;
  maybeConsumedItems: Set<string>;
  unconsumedHp: Map<string, { alive?: BattlePlanHpRange; fainted: boolean }>;
  recyclableItems: Map<string, string>;
  unburdenActive: Set<string>;
  stepEvents: string[];
  statusById: Map<string, BattleStatusName | undefined>;
  toxicCounterById: Map<string, number>;
  boostsById: Map<string, BattleStatBoosts>;
  hpById: Map<string, BattlePlanHpRange>;
  maxHpById: Map<string, number>;
  getActiveEntry: (actor: BattlePlanActor) => BattlePlanRosterEntry | undefined;
  getBoosts: (entry: BattlePlanRosterEntry) => BattleStatBoosts;
  getHp: (entry: BattlePlanRosterEntry) => BattlePlanHpRange;
}

export function resolveBattlePlanStateAction({
  action,
  activeEntry,
  generation,
  currentField: field,
  setField,
  cumulativeDamage,
  attackerHp: initialAttackerHp,
  defenderHp: initialDefenderHp,
  rosters,
  itemsById,
  consumedItems,
  maybeConsumedItems,
  unconsumedHp,
  recyclableItems,
  unburdenActive,
  stepEvents,
  statusById,
  toxicCounterById,
  boostsById,
  hpById,
  maxHpById,
  getActiveEntry,
  getBoosts,
  getHp,
}: StateActionContext): ResolvedBattlePlanStep {
  let currentField = field;
  let attackerHp = initialAttackerHp;
  let defenderHp = initialDefenderHp;
  if (action.itemChanges) {
    for (const [id, item] of Object.entries(action.itemChanges)) {
      const entry = rosters.attacker.find((candidate) => candidate.id === id);
      if (!entry || action.actor !== 'attacker') {
        return {
          action,
          damage: createHpRange(0, 0),
          cumulativeDamage,
          attackerHp,
          defenderHp,
          targetHp: defenderHp,
          targetMaxHp: 0,
          isKo: false,
          error: `Unable to assign an item to ${id}.`,
        };
      }
      itemsById.set(id, item);
      consumedItems.delete(id);
      maybeConsumedItems.delete(id);
      unconsumedHp.delete(id);
      recyclableItems.delete(id);
      if (item) unburdenActive.delete(id);
      stepEvents.push(
        `${entry.label}: ${item ? `given ${item}` : 'item removed'}`,
      );
    }
  }
  if (action.weather) {
    currentField = {
      ...currentField,
      weather: action.weather === 'none' ? undefined : action.weather,
    };
    setField(currentField);
  }
  if (action.terrain) {
    currentField = {
      ...currentField,
      terrain: action.terrain === 'none' ? undefined : action.terrain,
    };
    setField(currentField);
  }
  if (action.status) {
    statusById.set(
      activeEntry.id,
      action.status === 'none' ? undefined : action.status,
    );
    toxicCounterById.set(activeEntry.id, 0);
  }
  if (action.boosts) {
    const next = { ...getBoosts(activeEntry) };
    for (const [stat, stage] of Object.entries(action.boosts)) {
      if (stage !== undefined)
        next[stat as keyof BattleStatBoosts] = Math.max(-6, Math.min(6, stage));
    }
    boostsById.set(activeEntry.id, next);
  }
  if (action.hp !== undefined) {
    if (action.hp === 0 && !maxHpById.has(activeEntry.id)) {
      try {
        const maxHp = calculateEndOfTurnResidual({
          generation,
          combatant: activeEntry.combatant,
          field: currentField,
          toxicCounter: 0,
        }).maxHp;
        maxHpById.set(activeEntry.id, maxHp);
      } catch (error) {
        return {
          action,
          damage: createHpRange(0, 0),
          cumulativeDamage,
          attackerHp,
          defenderHp,
          targetHp: getHp(activeEntry),
          targetMaxHp: 0,
          isKo: false,
          error: `Unable to determine HP for ${activeEntry.label}: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
    const known = maxHpById.get(activeEntry.id);
    const hp = Math.max(0, known ? Math.min(known, action.hp) : action.hp);
    hpById.set(activeEntry.id, createHpRange(hp, hp));
    const heldState = unconsumedHp.get(activeEntry.id);
    if (heldState) {
      unconsumedHp.set(activeEntry.id, {
        alive: hp > 0 ? createHpRange(hp, hp) : undefined,
        fainted: hp === 0,
      });
    }
  }
  attackerHp = getHp(getActiveEntry('attacker')!);
  defenderHp = getHp(getActiveEntry('defender')!);
  const activeHp = getHp(activeEntry);
  return {
    action,
    damage: createHpRange(0, 0),
    cumulativeDamage,
    attackerHp,
    defenderHp,
    targetHp: activeHp,
    targetMaxHp: maxHpById.get(activeEntry.id) ?? 0,
    isKo: false,
    activePokemonId: activeEntry.id,
    activePokemonLabel: activeEntry.label,
  };
}
