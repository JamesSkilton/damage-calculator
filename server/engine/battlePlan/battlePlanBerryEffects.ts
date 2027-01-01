import type {
  BattlePlanHealing,
  BattlePlanHpRange,
  BattlePlanInput,
  BattlePlanRosterEntry,
} from 'domain/battlePlan';
import type { BattleStatBoosts, BattleStatusName } from 'domain/shared';
import { curesStatus, getHpBerry } from '../berries';
import { createHpRange, signed } from './battlePlanShared';

interface BerryContext {
  generation: BattlePlanInput['generation'];
  currentField: BattlePlanInput['field'];
  hpById: Map<string, BattlePlanHpRange>;
  maxHpById: Map<string, number>;
  statusById: Map<string, BattleStatusName | undefined>;
  toxicCounterById: Map<string, number>;
  unconsumedHp: Map<string, { alive?: BattlePlanHpRange; fainted: boolean }>;
  maybeConsumedItems: Set<string>;
  stepEvents: string[];
  stepHealing: BattlePlanHealing[];
  getHp: (entry: BattlePlanRosterEntry) => BattlePlanHpRange;
  heldItem: (entry: BattlePlanRosterEntry) => string | undefined;
  isBerry: (item: string | undefined) => boolean;
  canEat: (entry: BattlePlanRosterEntry) => boolean;
  markConsumed: (entry: BattlePlanRosterEntry, certain: boolean) => void;
  boostStat: (
    entry: BattlePlanRosterEntry,
    stat: keyof BattleStatBoosts,
    stages: number,
  ) => void;
}

export function createBattlePlanBerryEffects(context: BerryContext) {
  const {
    generation,
    hpById,
    maxHpById,
    statusById,
    toxicCounterById,
    unconsumedHp,
    maybeConsumedItems,
    stepEvents,
    stepHealing,
    getHp,
    heldItem,
    isBerry,
    canEat,
    markConsumed,
    boostStat,
  } = context;
  const recordCheekPouch = (
    entry: BattlePlanRosterEntry,
    certain: boolean,
    gains: number[],
  ) => {
    const min = Math.min(...gains);
    const max = Math.max(...gains);
    if (max > 0) {
      stepEvents.push(
        `${entry.label}: Cheek Pouch ${certain ? 'restored' : 'possibly restored'} ${min === max ? max : `${min}-${max}`} HP`,
      );
      stepHealing.push({
        pokemonId: entry.id,
        source: 'Cheek Pouch',
        amount: { min, max },
      });
    }
  };

  const applyCheekPouch = (
    entry: BattlePlanRosterEntry,
    certain: boolean,
    threshold?: number,
  ) => {
    if (entry.combatant.ability !== 'Cheek Pouch') return;
    const maxHp = maxHpById.get(entry.id) ?? 0;
    const hp = getHp(entry);
    if (maxHp <= 0 || hp.max <= 0) return;
    const amount = Math.max(1, Math.floor(maxHp / 3));
    const candidates = [
      hp.min,
      hp.max,
      1,
      ...(threshold === undefined ? [] : [threshold, threshold + 1]),
    ].filter((value) => value >= hp.min && value <= hp.max);
    const gain = (value: number) =>
      value > 0 && (threshold === undefined || value <= threshold)
        ? Math.min(maxHp - value, amount)
        : 0;
    const healed = candidates.map((value) => value + gain(value));
    hpById.set(
      entry.id,
      createHpRange(
        certain || threshold !== undefined ? Math.min(...healed) : hp.min,
        Math.max(...healed),
      ),
    );
    recordCheekPouch(
      entry,
      certain,
      certain || threshold !== undefined
        ? candidates.map(gain)
        : [0, ...candidates.map(gain)],
    );
  };

  const applyEatenBerry = (
    item: string,
    eater: BattlePlanRosterEntry,
    certain = true,
  ) => {
    stepEvents.push(
      `${eater.label}: ${certain ? 'ate' : 'possibly ate'} ${item}`,
    );
    const berry = getHpBerry(item, generation, eater.combatant.ability);
    const effect = berry?.effect;
    const maxHp = maxHpById.get(eater.id) ?? 0;
    const hp = getHp(eater);
    if (effect?.kind === 'heal' && maxHp > 0) {
      const candidates = [hp.min, hp.max, 1].filter(
        (value) => value >= hp.min && value <= hp.max,
      );
      const heal = (value: number) =>
        value > 0 ? Math.min(maxHp - value, effect.amount(maxHp)) : 0;
      const healed = candidates.map(
        (value) => value + (certain ? heal(value) : 0),
      );
      const possibleHealed = candidates.map((value) => value + heal(value));
      hpById.set(
        eater.id,
        createHpRange(
          Math.min(...(certain ? healed : candidates)),
          Math.max(...possibleHealed),
        ),
      );
      const minHeal = certain ? Math.min(...candidates.map(heal)) : 0;
      const maxHeal = Math.max(...candidates.map(heal));
      if (maxHeal > 0) {
        stepEvents.push(
          `${eater.label}: ${item} restored ${maxHeal === minHeal ? maxHeal : `${minHeal}-${maxHeal}`} HP`,
        );
        stepHealing.push({
          pokemonId: eater.id,
          source: item,
          amount: { min: minHeal, max: maxHeal },
        });
      }
    } else if (effect?.kind === 'boost') {
      if (certain) boostStat(eater, effect.stat, effect.stages);
      stepEvents.push(
        `${eater.label}: ${item} ${certain ? 'raised' : 'may raise'} ${effect.stat.toUpperCase()} ${signed(effect.stages)}`,
      );
    } else if (effect?.kind === 'random-boost') {
      stepEvents.push(`${eater.label}: ${item} sharply raised a random stat`);
    }

    const status = statusById.get(eater.id);
    if (status && curesStatus(item, status)) {
      if (certain) {
        statusById.set(eater.id, undefined);
        toxicCounterById.set(eater.id, 0);
      }
      stepEvents.push(
        `${eater.label}: ${item} ${certain ? 'cured' : 'may cure'} ${status}`,
      );
    }
    applyCheekPouch(eater, certain);
  };

  /** Consumes the active Pokémon's low-HP item if its HP is at or below its threshold. Returns the HP healed. */
  const eatHpBerry = (entry: BattlePlanRosterEntry): number => {
    const item = heldItem(entry);
    const berry = getHpBerry(item, generation, entry.combatant.ability);
    const maxHp = maxHpById.get(entry.id) ?? 0;
    const hp = getHp(entry);
    if (!item || !berry || maxHp <= 0 || hp.max <= 0) return 0;
    if (
      item === 'Berry Juice'
        ? entry.combatant.ability === 'Klutz' ||
          context.currentField.isMagicRoom
        : !canEat(entry)
    )
      return 0;

    const triggers = (value: number) =>
      value > 0 && value <= maxHp * berry.threshold;
    const previous = unconsumedHp.get(entry.id);
    const eligible = previous ? previous.alive : hp;
    if (!eligible || !triggers(Math.max(1, eligible.min))) return 0;
    const wasMaybe = maybeConsumedItems.has(entry.id);
    const certain =
      hp.min > 0 &&
      eligible.min > 0 &&
      triggers(eligible.max) &&
      !previous?.fainted;
    const label = certain && !wasMaybe ? item : `${item} (possibly)`;
    const threshold = Math.floor(maxHp * berry.threshold);
    const remaining = {
      alive:
        eligible.max > threshold
          ? createHpRange(Math.max(eligible.min, threshold + 1), eligible.max)
          : undefined,
      fainted: previous?.fainted ?? eligible.min === 0,
    };
    markConsumed(entry, certain);
    if (!certain) unconsumedHp.set(entry.id, remaining);

    const { effect } = berry;
    if (effect.kind === 'heal') {
      const candidates = [
        eligible.min,
        eligible.max,
        1,
        threshold,
        threshold + 1,
      ].filter((value) => value >= eligible.min && value <= eligible.max);
      const gain = (value: number) =>
        triggers(value) ? Math.min(maxHp - value, effect.amount(maxHp)) : 0;
      const pouchGain = (value: number) =>
        isBerry(item) &&
        entry.combatant.ability === 'Cheek Pouch' &&
        triggers(value)
          ? Math.min(
              maxHp - value - gain(value),
              Math.max(1, Math.floor(maxHp / 3)),
            )
          : 0;
      const healedHp = candidates.map(
        (value) => value + gain(value) + pouchGain(value),
      );
      const gains = candidates.map(gain);
      hpById.set(
        entry.id,
        createHpRange(
          Math.min(...healedHp, ...(wasMaybe ? [hp.min] : [])),
          Math.max(...healedHp, ...(wasMaybe ? [hp.max] : [])),
        ),
      );
      const healMin = wasMaybe ? 0 : Math.min(...gains);
      const healMax = Math.max(...gains);
      stepEvents.push(
        `${entry.label}: ${label} restored ${healMax === healMin ? healMax : `${healMin}-${healMax}`} HP`,
      );
      if (healMax > 0) {
        stepHealing.push({
          pokemonId: entry.id,
          source: item,
          amount: { min: healMin, max: healMax },
        });
      }
      recordCheekPouch(entry, certain && !wasMaybe, [
        ...(wasMaybe ? [0] : []),
        ...candidates.map(pouchGain),
      ]);
      return healMax;
    }
    if (effect.kind === 'boost') {
      if (certain) boostStat(entry, effect.stat, effect.stages);
      stepEvents.push(
        `${entry.label}: ${label} ${certain ? 'raised' : 'may raise'} ${effect.stat.toUpperCase()} ${signed(effect.stages)}`,
      );
    } else if (effect.kind === 'random-boost') {
      stepEvents.push(`${entry.label}: ${label} sharply raised a random stat`);
    } else {
      stepEvents.push(`${entry.label}: ${label} was eaten`);
    }
    applyCheekPouch(entry, certain, Math.floor(maxHp * berry.threshold));
    return 0;
  };

  return { applyCheekPouch, applyEatenBerry, eatHpBerry };
}
