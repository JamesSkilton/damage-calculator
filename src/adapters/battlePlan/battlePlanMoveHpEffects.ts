import type { BattleCombatant } from 'domain/combatant';
import type {
  BattlePlanHealing,
  BattlePlanHpRange,
  BattlePlanInput,
  BattlePlanMoveAction,
  BattlePlanRosterEntry,
} from 'domain/battlePlan';
import type { BattleCalcDetails } from '../battleCalc/battleCalc.types';
import { createHpRange } from './battlePlanShared';

interface MoveHpContext {
  action: BattlePlanMoveAction;
  activeEntry: BattlePlanRosterEntry;
  details: BattleCalcDetails;
  damage: BattlePlanHpRange;
  hpBeforeDamage: BattlePlanHpRange;
  hpById: Map<string, BattlePlanHpRange>;
  stepEvents: string[];
  getHp: (entry: BattlePlanRosterEntry) => BattlePlanHpRange;
  updateUnconsumedHp: (
    entry: BattlePlanRosterEntry,
    update: (hp: BattlePlanHpRange) => BattlePlanHpRange,
  ) => void;
}

interface DrainContext extends MoveHpContext {
  actingCombatant: BattleCombatant;
  targetCombatant: BattleCombatant;
  currentField: BattlePlanInput['field'];
  heldItem: (entry: BattlePlanRosterEntry) => string | undefined;
  stepHealing: BattlePlanHealing[];
}

export function applyBattlePlanDrain({
  action,
  activeEntry,
  details,
  damage,
  hpBeforeDamage,
  hpById,
  stepEvents,
  getHp,
  updateUnconsumedHp,
  actingCombatant,
  targetCombatant,
  currentField,
  heldItem,
  stepHealing,
}: DrainContext): void {
  if (details.drain && damage.max > 0) {
    const [numerator, denominator] = details.drain;
    const bigRoot =
      heldItem(activeEntry) === 'Big Root' &&
      actingCombatant.ability !== 'Klutz' &&
      !currentField.isMagicRoom;
    const drain = (dealt: number) => {
      if (dealt <= 0) return 0;
      const amount = Math.max(1, Math.round((dealt * numerator) / denominator));
      return bigRoot ? Math.floor((amount * 5324) / 4096) : amount;
    };
    const totalDrain = (bound: 'min' | 'max', hp: number) => {
      let remaining = hp;
      let total = 0;
      const hits = details.drainHitDamage ?? [damage];
      for (const hit of hits) {
        const dealt = Math.min(hit[bound], remaining);
        total += drain(dealt);
        remaining -= dealt;
      }
      return total;
    };
    const minDrain =
      damage.min === 0 ? 0 : totalDrain('min', hpBeforeDamage.min);
    const maxDrain = totalDrain('max', hpBeforeDamage.max);
    const current = getHp(activeEntry);
    if (targetCombatant.ability === 'Liquid Ooze') {
      if (actingCombatant.ability !== 'Magic Guard') {
        hpById.set(
          activeEntry.id,
          createHpRange(current.min - maxDrain, current.max - minDrain),
        );
        updateUnconsumedHp(activeEntry, (hp) =>
          createHpRange(hp.min - maxDrain, hp.max - minDrain),
        );
        stepEvents.push(`${activeEntry.label}: hurt by Liquid Ooze`);
      }
    } else {
      const maxHp = details.attackerMaxHp;
      hpById.set(
        activeEntry.id,
        createHpRange(
          current.min > 0 ? Math.min(maxHp, current.min + minDrain) : 0,
          Math.min(maxHp, current.max + maxDrain),
        ),
      );
      updateUnconsumedHp(activeEntry, (hp) =>
        createHpRange(
          Math.min(maxHp, hp.min + minDrain),
          Math.min(maxHp, hp.max + maxDrain),
        ),
      );
      const minHeal =
        current.min > 0 ? Math.min(minDrain, maxHp - current.max) : 0;
      const maxHeal =
        current.max > 0 ? Math.min(maxDrain, maxHp - current.min) : 0;
      if (maxHeal > 0)
        stepHealing.push({
          pokemonId: activeEntry.id,
          source: action.move.name,
          amount: { min: minHeal, max: maxHeal },
        });
    }
  }
}

interface RecoilContext extends MoveHpContext {
  generation: BattlePlanInput['generation'];
  ability: string | undefined;
  nextTargetHp: BattlePlanHpRange;
}

export function applyBattlePlanRecoil({
  action,
  activeEntry,
  details,
  damage,
  hpBeforeDamage,
  hpById,
  stepEvents,
  getHp,
  updateUnconsumedHp,
  generation,
  ability,
  nextTargetHp,
}: RecoilContext): number {
  let minRecoil = 0;
  let maxRecoil = 0;
  if (details.recoil && ability !== 'Rock Head' && ability !== 'Magic Guard') {
    const [numerator, denominator] = details.recoil;
    const recoilForDamage = (dealt: number) => {
      if (dealt <= 0) return 0;
      const amount = (dealt * numerator) / denominator;
      return Math.max(
        1,
        generation >= 1 && generation <= 4
          ? Math.floor(amount)
          : Math.round(amount),
      );
    };
    minRecoil = recoilForDamage(Math.min(damage.min, hpBeforeDamage.min));
    maxRecoil = recoilForDamage(Math.min(damage.max, hpBeforeDamage.max));
    if (generation === 1 && nextTargetHp.min === 0) minRecoil = 0;
    if (generation === 1) {
      maxRecoil =
        damage.min >= hpBeforeDamage.max
          ? 0
          : recoilForDamage(Math.min(damage.max, hpBeforeDamage.max - 1));
    }
  } else if (details.struggleRecoil) {
    const amount = Math.max(
      1,
      generation === 4
        ? Math.floor(details.attackerMaxHp / 4)
        : Math.round(details.attackerMaxHp / 4),
    );
    minRecoil = damage.min > 0 ? amount : 0;
    maxRecoil = damage.max > 0 ? amount : 0;
  } else if (details.mindBlownRecoil && ability !== 'Magic Guard') {
    const amount = Math.max(1, Math.round(details.attackerMaxHp / 2));
    minRecoil =
      action.move.name === 'Chloroblast' && damage.min === 0 ? 0 : amount;
    maxRecoil =
      action.move.name === 'Chloroblast' && damage.max === 0 ? 0 : amount;
  }
  if (maxRecoil > 0) {
    const current = getHp(activeEntry);
    hpById.set(
      activeEntry.id,
      createHpRange(current.min - maxRecoil, current.max - minRecoil),
    );
    updateUnconsumedHp(activeEntry, (hp) =>
      createHpRange(hp.min - maxRecoil, hp.max - minRecoil),
    );
    stepEvents.push(`${activeEntry.label}: hurt by ${action.move.name} recoil`);
  }

  return maxRecoil;
}
