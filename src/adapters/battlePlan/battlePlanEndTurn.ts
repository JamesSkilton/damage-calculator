import type { BattleCombatant } from 'domain/combatant';
import type {
  BattlePlanActor,
  BattlePlanEndTurnAction,
  BattlePlanHealing,
  BattlePlanHpRange,
  BattlePlanInput,
  BattlePlanResidual,
  BattlePlanRosterEntry,
} from 'domain/battlePlan';
import type { BattleStatusName } from 'domain/shared';
import {
  calculateEndOfTurnResidual,
  type EndOfTurnResidual,
} from 'calc-runtime';
import { curesStatus } from '../berries';
import {
  createHpRange,
  type BattlePlanTrap,
  type ResolvedBattlePlanStep,
} from './battlePlanShared';

interface EndTurnContext {
  action: BattlePlanEndTurnAction;
  activeEntry: BattlePlanRosterEntry;
  generation: BattlePlanInput['generation'];
  currentField: BattlePlanInput['field'];
  cumulativeDamage: BattlePlanHpRange;
  attackerHp: BattlePlanHpRange;
  defenderHp: BattlePlanHpRange;
  hpById: Map<string, BattlePlanHpRange>;
  maxHpById: Map<string, number>;
  statusById: Map<string, BattleStatusName | undefined>;
  toxicCounterById: Map<string, number>;
  typeOverridesById: Map<string, BattleCombatant['types']>;
  traps: Map<string, BattlePlanTrap>;
  flinchedIds: Set<string>;
  stepHealing: BattlePlanHealing[];
  getActiveEntry: (actor: BattlePlanActor) => BattlePlanRosterEntry | undefined;
  getHp: (entry: BattlePlanRosterEntry) => BattlePlanHpRange;
  updateUnconsumedHp: (
    entry: BattlePlanRosterEntry,
    update: (hp: BattlePlanHpRange) => BattlePlanHpRange,
  ) => void;
  heldItem: (entry: BattlePlanRosterEntry) => string | undefined;
  isBerry: (item: string | undefined) => boolean;
  canEat: (entry: BattlePlanRosterEntry) => boolean;
  markConsumed: (entry: BattlePlanRosterEntry, certain: boolean) => void;
  applyCheekPouch: (entry: BattlePlanRosterEntry, certain: boolean) => void;
  eatHpBerry: (entry: BattlePlanRosterEntry) => number;
}

export function resolveBattlePlanEndTurn({
  action,
  activeEntry,
  generation,
  currentField,
  cumulativeDamage,
  attackerHp: initialAttackerHp,
  defenderHp: initialDefenderHp,
  hpById,
  maxHpById,
  statusById,
  toxicCounterById,
  typeOverridesById,
  traps,
  flinchedIds,
  stepHealing,
  getActiveEntry,
  getHp,
  updateUnconsumedHp,
  heldItem,
  isBerry,
  canEat,
  markConsumed,
  applyCheekPouch,
  eatHpBerry,
}: EndTurnContext): ResolvedBattlePlanStep {
  let attackerHp = initialAttackerHp;
  let defenderHp = initialDefenderHp;
  flinchedIds.clear();
  const residual = {} as Record<BattlePlanActor, BattlePlanResidual>;
  const seedParts: Partial<
    Record<BattlePlanActor, BattlePlanResidual['parts']>
  > = {};
  for (const side of ['attacker', 'defender'] as const) {
    const entry = getActiveEntry(side)!;
    if (!maxHpById.has(entry.id)) {
      try {
        const maxHp = calculateEndOfTurnResidual({
          generation,
          combatant: entry.combatant,
          field: currentField,
          toxicCounter: 0,
        }).maxHp;
        maxHpById.set(entry.id, maxHp);
        if (getHp(entry).max === 0)
          hpById.set(entry.id, createHpRange(maxHp, maxHp));
      } catch (error) {
        return {
          action,
          damage: createHpRange(0, 0),
          cumulativeDamage,
          attackerHp,
          defenderHp,
          targetHp: defenderHp,
          targetMaxHp: 0,
          isKo: false,
          error: `Unable to determine HP for ${entry.label}: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
  }
  for (const side of ['attacker', 'defender'] as const) {
    const other = side === 'attacker' ? 'defender' : 'attacker';
    const seeded = getActiveEntry(side)!;
    const recipient = getActiveEntry(other)!;
    const condition =
      side === 'attacker'
        ? currentField.attackerSide
        : currentField.defenderSide;
    const seededHp = getHp(seeded);
    const recipientHp = getHp(recipient);
    if (
      !condition.isSeeded ||
      seededHp.max === 0 ||
      seeded.combatant.ability === 'Magic Guard'
    )
      continue;
    const amount = Math.max(
      1,
      Math.floor(maxHpById.get(seeded.id)! / (generation === 1 ? 16 : 8)),
    );
    const loss = {
      min: Math.min(amount, seededHp.min),
      max: Math.min(amount, seededHp.max),
    };
    hpById.set(
      seeded.id,
      createHpRange(seededHp.min - amount, seededHp.max - amount),
    );
    updateUnconsumedHp(seeded, (hp) =>
      createHpRange(hp.min - amount, hp.max - amount),
    );
    (seedParts[side] ??= []).push({
      source: 'Leech Seed',
      amount: loss.max,
    });
    const bigRoot =
      heldItem(recipient) === 'Big Root' &&
      recipient.combatant.ability !== 'Klutz' &&
      !currentField.isMagicRoom;
    const gain = (value: number) =>
      bigRoot ? Math.floor((value * 5324) / 4096) : value;
    const minGain = recipientHp.min > 0 ? gain(loss.min) : 0;
    const maxGain = recipientHp.max > 0 ? gain(loss.max) : 0;
    if (seeded.combatant.ability === 'Liquid Ooze') {
      if (recipient.combatant.ability !== 'Magic Guard') {
        hpById.set(
          recipient.id,
          createHpRange(recipientHp.min - maxGain, recipientHp.max - minGain),
        );
        updateUnconsumedHp(recipient, (hp) =>
          createHpRange(hp.min - maxGain, hp.max - minGain),
        );
        (seedParts[other] ??= []).push({
          source: 'Liquid Ooze',
          amount: maxGain,
        });
      }
    } else {
      const maxHp = maxHpById.get(recipient.id)!;
      hpById.set(
        recipient.id,
        createHpRange(
          recipientHp.min > 0 ? Math.min(maxHp, recipientHp.min + minGain) : 0,
          Math.min(maxHp, recipientHp.max + maxGain),
        ),
      );
      updateUnconsumedHp(recipient, (hp) =>
        createHpRange(
          Math.min(maxHp, hp.min + minGain),
          Math.min(maxHp, hp.max + maxGain),
        ),
      );
      const healed = {
        min: Math.min(minGain, maxHp - recipientHp.max),
        max: Math.min(maxGain, maxHp - recipientHp.min),
      };
      if (healed.max > 0 || healed.min > 0) {
        stepHealing.push({
          pokemonId: recipient.id,
          source: 'Leech Seed',
          amount: healed,
        });
      }
      (seedParts[other] ??= []).push({
        source: 'Leech Seed recovery',
        amount: -maxGain,
      });
    }
  }
  for (const side of ['attacker', 'defender'] as const) {
    const entry = getActiveEntry(side);
    if (!entry) continue;
    let hp = getHp(entry);
    let tick: EndOfTurnResidual = {
      maxHp: maxHpById.get(entry.id) ?? 0,
      damage: 0,
      sources: [],
      parts: [],
    };
    if (hp.max > 0) {
      const trap = traps.get(entry.id);
      if (trap) {
        const source = getActiveEntry(
          side === 'attacker' ? 'defender' : 'attacker',
        );
        if (!source || source.id !== trap.sourceId || getHp(source).max === 0) {
          traps.delete(entry.id);
        } else {
          if (getHp(source).min === 0) trap.minTurns = 0;
          if (entry.combatant.ability !== 'Magic Guard') {
            const bindingBand =
              heldItem(source) === 'Binding Band' &&
              source.combatant.ability !== 'Klutz' &&
              !currentField.isMagicRoom;
            const divisor =
              generation > 5 ? (bindingBand ? 6 : 8) : bindingBand ? 8 : 16;
            const amount = Math.max(
              1,
              Math.floor(maxHpById.get(entry.id)! / divisor),
            );
            const certain = trap.minTurns > 0;
            hpById.set(
              entry.id,
              createHpRange(hp.min - amount, hp.max - (certain ? amount : 0)),
            );
            updateUnconsumedHp(entry, (heldHp) =>
              createHpRange(
                heldHp.min - amount,
                heldHp.max - (certain ? amount : 0),
              ),
            );
            (seedParts[side] ??= []).push({
              source: certain ? trap.move : `${trap.move} (possibly)`,
              amount,
            });
            hp = getHp(entry);
          }
          trap.minTurns--;
          trap.maxTurns--;
          if (trap.maxTurns <= 0) traps.delete(entry.id);
        }
      }
      const counter = toxicCounterById.get(entry.id) ?? 0;
      let curedBy: string | undefined;
      const currentStatus = statusById.get(entry.id);
      if (
        currentStatus &&
        canEat(entry) &&
        curesStatus(heldItem(entry), currentStatus)
      ) {
        curedBy = `${heldItem(entry)} (cures ${currentStatus})`;
        statusById.set(entry.id, undefined);
        toxicCounterById.set(entry.id, 0);
        markConsumed(entry, true);
      }
      try {
        tick = calculateEndOfTurnResidual({
          generation,
          combatant: {
            ...entry.combatant,
            item: heldItem(entry),
            status: statusById.get(entry.id),
          },
          field: currentField,
          toxicCounter: counter,
          types: typeOverridesById.get(entry.id),
        });
      } catch {
        // Unknown species etc.: leave HP untouched.
      }
      if (curedBy) tick.sources = [...tick.sources, curedBy];
      if (statusById.get(entry.id) === 'tox')
        toxicCounterById.set(entry.id, counter + 1);
      if (tick.inflictedStatus) {
        statusById.set(entry.id, tick.inflictedStatus);
        toxicCounterById.set(entry.id, 0);
      }
      maxHpById.set(entry.id, tick.maxHp);
      if (curedBy) {
        applyCheekPouch(entry, true);
        hp = getHp(entry);
      }
      const apply = (value: number) =>
        value > 0 ? Math.min(tick.maxHp, Math.max(0, value - tick.damage)) : 0;
      const next = createHpRange(apply(hp.min), apply(hp.max));
      hpById.set(entry.id, next);
      updateUnconsumedHp(entry, (heldHp) =>
        createHpRange(apply(heldHp.min), apply(heldHp.max)),
      );
      if (tick.parts.every((part) => part.amount < 0)) {
        let recoveryHp = hp;
        for (const part of tick.parts) {
          const amount = {
            min:
              recoveryHp.min > 0
                ? Math.max(
                    0,
                    Math.min(-part.amount, tick.maxHp - recoveryHp.max),
                  )
                : 0,
            max: Math.max(
              0,
              Math.min(-part.amount, tick.maxHp - recoveryHp.min),
            ),
          };
          if (amount.max > 0) {
            stepHealing.push({
              pokemonId: entry.id,
              source: part.source,
              amount,
            });
          }
          recoveryHp = createHpRange(
            recoveryHp.min > 0
              ? Math.min(tick.maxHp, recoveryHp.min - part.amount)
              : 0,
            Math.min(tick.maxHp, recoveryHp.max - part.amount),
          );
        }
      }
      const healingItem = heldItem(entry);
      const healed = eatHpBerry(entry);
      if (healed > 0) {
        tick.parts = [
          ...tick.parts,
          {
            source: healingItem!,
            amount: -healed,
            berry: isBerry(healingItem),
          },
        ];
        tick.sources = [...tick.sources, healingItem!];
      }
    }
    const seededParts = seedParts[side] ?? [];
    residual[side] = {
      label: entry.label,
      damage:
        tick.damage + seededParts.reduce((sum, part) => sum + part.amount, 0),
      maxHp: tick.maxHp || maxHpById.get(entry.id) || 0,
      sources: [...seededParts.map((part) => part.source), ...tick.sources],
      parts: [...seededParts, ...tick.parts],
    };
  }
  attackerHp = getHp(getActiveEntry('attacker')!);
  defenderHp = getHp(getActiveEntry('defender')!);
  return {
    action,
    damage: createHpRange(0, 0),
    cumulativeDamage,
    attackerHp,
    defenderHp,
    targetHp: defenderHp,
    targetMaxHp: residual.defender?.maxHp ?? 0,
    isKo: attackerHp.max === 0 || defenderHp.max === 0,
    residual,
    activePokemonId: activeEntry.id,
    activePokemonLabel: activeEntry.label,
  };
}
