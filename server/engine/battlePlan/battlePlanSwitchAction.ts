import type { BattleCombatant } from 'domain/combatant';
import type {
  BattlePlanActor,
  BattlePlanHpRange,
  BattlePlanInput,
  BattlePlanRosterEntry,
  BattlePlanSwitchAction,
} from 'domain/battlePlan';
import type { BattleStatBoosts } from 'domain/shared';
import { calculateEndOfTurnResidual, isBattleGrounded } from 'calc-runtime';
import {
  createHpRange,
  signed,
  type ResolvedBattlePlanStep,
} from './battlePlanShared';

interface SwitchActionContext {
  action: BattlePlanSwitchAction;
  activeEntry: BattlePlanRosterEntry;
  targetEntry: BattlePlanRosterEntry;
  generation: BattlePlanInput['generation'];
  currentField: BattlePlanInput['field'];
  setField: (field: BattlePlanInput['field']) => void;
  cumulativeDamage: BattlePlanHpRange;
  attackerHp: BattlePlanHpRange;
  defenderHp: BattlePlanHpRange;
  rosters: Record<BattlePlanActor, BattlePlanRosterEntry[]>;
  activeIds: Record<BattlePlanActor, string>;
  hpById: Map<string, BattlePlanHpRange>;
  maxHpById: Map<string, number>;
  flinchedIds: Set<string>;
  toxicCounterById: Map<string, number>;
  boostsById: Map<string, BattleStatBoosts>;
  typesById: Map<string, BattleCombatant['types']>;
  typeOverridesById: Map<string, BattleCombatant['types']>;
  unburdenActive: Set<string>;
  stepEvents: string[];
  getActiveEntry: (actor: BattlePlanActor) => BattlePlanRosterEntry | undefined;
  getHp: (entry: BattlePlanRosterEntry) => BattlePlanHpRange;
  getBoosts: (entry: BattlePlanRosterEntry) => BattleStatBoosts;
  clearTrapsOnSwitch: (id: string) => void;
  applyIntimidate: (
    source: BattlePlanRosterEntry,
    target: BattlePlanRosterEntry,
  ) => void;
  liveCombatant: (
    entry: BattlePlanRosterEntry,
    hp: BattlePlanHpRange,
  ) => BattleCombatant;
  boostStat: (
    entry: BattlePlanRosterEntry,
    stat: keyof BattleStatBoosts,
    stages: number,
  ) => void;
  markConsumed: (entry: BattlePlanRosterEntry, certain: boolean) => void;
}

export function resolveBattlePlanSwitchAction({
  action,
  activeEntry,
  targetEntry,
  generation,
  currentField: field,
  setField,
  cumulativeDamage,
  attackerHp: initialAttackerHp,
  defenderHp: initialDefenderHp,
  rosters,
  activeIds,
  hpById,
  maxHpById,
  flinchedIds,
  toxicCounterById,
  boostsById,
  typesById,
  typeOverridesById,
  unburdenActive,
  stepEvents,
  getActiveEntry,
  getHp,
  getBoosts,
  clearTrapsOnSwitch,
  applyIntimidate,
  liveCombatant,
  boostStat,
  markConsumed,
}: SwitchActionContext): ResolvedBattlePlanStep {
  const actor = action.actor;
  let currentField = field;
  let attackerHp = initialAttackerHp;
  let defenderHp = initialDefenderHp;
  const nextEntry = rosters[actor].find(
    (entry) => entry.id === action.targetPokemonId,
  );
  if (!nextEntry) {
    return {
      action,
      damage: createHpRange(0, 0),
      cumulativeDamage,
      attackerHp,
      defenderHp,
      targetHp: getHp(targetEntry),
      targetMaxHp: maxHpById.get(targetEntry.id) ?? 0,
      isKo: false,
      activePokemonId: activeEntry.id,
      activePokemonLabel: activeEntry.label,
      error: `Unknown switch target: ${action.targetPokemonId}`,
    };
  }
  if (!maxHpById.has(nextEntry.id)) {
    try {
      const hp = calculateEndOfTurnResidual({
        generation,
        combatant: nextEntry.combatant,
        field: currentField,
        toxicCounter: 0,
      }).maxHp;
      maxHpById.set(nextEntry.id, hp);
      if (hpById.get(nextEntry.id)?.max === 0) {
        hpById.set(nextEntry.id, createHpRange(hp, hp));
      }
    } catch (error) {
      return {
        action,
        damage: createHpRange(0, 0),
        cumulativeDamage,
        attackerHp,
        defenderHp,
        targetHp: getHp(targetEntry),
        targetMaxHp: maxHpById.get(targetEntry.id) ?? 0,
        isKo: false,
        activePokemonId: activeEntry.id,
        activePokemonLabel: activeEntry.label,
        error: `Unable to determine HP for switch target ${nextEntry.id}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  flinchedIds.delete(activeEntry.id);
  clearTrapsOnSwitch(activeEntry.id);
  hpById.set(activeEntry.id, getHp(activeEntry));
  toxicCounterById.set(activeEntry.id, 0);
  boostsById.set(activeEntry.id, { ...activeEntry.combatant.boosts });
  typesById.set(activeEntry.id, activeEntry.combatant.types);
  typeOverridesById.delete(activeEntry.id);
  unburdenActive.delete(activeEntry.id);
  const sideKey = actor === 'attacker' ? 'attackerSide' : 'defenderSide';
  currentField = {
    ...currentField,
    [sideKey]: { ...currentField[sideKey], isSeeded: false },
  };
  setField(currentField);
  activeIds[actor] = nextEntry.id;
  if (nextEntry.id !== activeEntry.id) applyIntimidate(nextEntry, targetEntry);
  const incoming = liveCombatant(nextEntry, getHp(nextEntry));
  const itemActive = !currentField.isMagicRoom && incoming.ability !== 'Klutz';
  if (
    generation >= 6 &&
    nextEntry.id !== activeEntry.id &&
    currentField[sideKey].isStickyWeb &&
    !(generation >= 8 && itemActive && incoming.item === 'Heavy-Duty Boots') &&
    isBattleGrounded({
      generation,
      combatant: incoming,
      field: currentField,
    })
  ) {
    const ability = incoming.ability;
    const blocked =
      ['Clear Body', 'White Smoke', 'Full Metal Body'].includes(
        ability ?? '',
      ) ||
      (ability === 'Flower Veil' && incoming.types.includes('Grass')) ||
      (generation >= 9 && itemActive && incoming.item === 'Clear Amulet');
    if (!blocked || ability === 'Contrary') {
      const stages =
        ability === 'Contrary' ? 1 : ability === 'Simple' ? -2 : -1;
      const previous = getBoosts(nextEntry).spe ?? 0;
      boostStat(nextEntry, 'spe', stages);
      const change = (getBoosts(nextEntry).spe ?? 0) - previous;
      if (change !== 0) {
        stepEvents.push(
          `${nextEntry.label}: Sticky Web changed Speed ${signed(change)}`,
        );
        if (change < 0 && ability === 'Defiant') boostStat(nextEntry, 'atk', 2);
        if (change < 0 && ability === 'Competitive')
          boostStat(nextEntry, 'spa', 2);
        if (change < 0 && itemActive && incoming.item === 'White Herb') {
          const restored = { ...getBoosts(nextEntry) };
          for (const stat of Object.keys(
            restored,
          ) as (keyof BattleStatBoosts)[]) {
            if ((restored[stat] ?? 0) < 0) restored[stat] = 0;
          }
          boostsById.set(nextEntry.id, restored);
          markConsumed(nextEntry, true);
          stepEvents.push(
            `${nextEntry.label}: White Herb restored lowered stats`,
          );
        }
      }
    }
  }
  attackerHp = getHp(getActiveEntry('attacker')!);
  defenderHp = getHp(getActiveEntry('defender')!);
  const switchedHp = getHp(nextEntry);
  return {
    action,
    damage: createHpRange(0, 0),
    cumulativeDamage,
    attackerHp,
    defenderHp,
    targetHp: switchedHp,
    targetMaxHp: maxHpById.get(nextEntry.id) ?? 0,
    isKo: false,
    activePokemonId: nextEntry.id,
    activePokemonLabel: nextEntry.label,
  };
}
