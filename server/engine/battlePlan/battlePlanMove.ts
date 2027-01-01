import type {
  BattlePlanMoveAction,
  BattlePlanRosterEntry,
} from 'domain/battlePlan';
import { cachedBattleCalcBreakdowns as buildBattleCalcBreakdowns } from '../battleCalcCache';
import { getInflictedStatus, inflictsConfusion } from '../moveStatus';
import { curesConfusion, curesStatus } from '../berries';
import { getBerryResistType, getFlingPower } from 'calc-runtime/core/items';
import { Generations } from 'calc-runtime/core/data';
import { toID } from 'calc-runtime/core/util';
import {
  applyBattlePlanDrain,
  applyBattlePlanRecoil,
} from './battlePlanMoveHpEffects';
import {
  guaranteedMoveStatDrops,
  partialTrappingMoves,
} from './battlePlan.constants';
import { createHpRange, type ResolvedBattlePlanStep } from './battlePlanShared';
import { applyBattlePlanMoveFieldEffects } from './battlePlanMoveFieldEffects';
import {
  applyBattlePlanHitBerry,
  applyBattlePlanItemMove,
} from './battlePlanMoveItemEffects';
import type { BattlePlanState } from './battlePlanState';
import type { createBattlePlanBerryEffects } from './battlePlanBerryEffects';
import {
  doublesAgainstSemiInvulnerable,
  hitsSemiInvulnerable,
  isKnownSelfTargetingMove,
  semiInvulnerability,
  skipsChargeInWeather,
  twoTurnMove,
} from './battlePlanTwoTurn';

export function resolveBattlePlanMove(
  state: BattlePlanState,
  action: BattlePlanMoveAction,
  activeEntry: BattlePlanRosterEntry,
  targetEntry: BattlePlanRosterEntry,
  berryEffects: ReturnType<typeof createBattlePlanBerryEffects>,
): ResolvedBattlePlanStep {
  const {
    generation,
    getTypes,
    getHp,
    maxHpById,
    heldItem,
    eatenBerries,
    maybeEatenBerries,
    isBerry,
    canEat,
    recyclableItems,
    maybeConsumedItems,
    flinchedIds,
    stepEvents,
    stepHealing,
    hpById,
    getActiveEntry,
    liveCombatant,
    typeOverridesById,
    markConsumed,
    updateUnconsumedHp,
    applyMoveStatDrop,
    traps,
    effectiveAbility,
    statusById,
    toxicCounterById,
    chargingMoves,
  } = state;
  const { applyCheekPouch, eatHpBerry } = berryEffects;
  const actor = action.actor;
  const isAttackerAction = actor === 'attacker';
  const actingCombatant = activeEntry.combatant;
  const targetCombatant = {
    ...targetEntry.combatant,
    types: getTypes(targetEntry),
  };
  const targetHp = getHp(targetEntry);
  const actingHp = getHp(activeEntry);

  if (maxHpById.has(activeEntry.id) && actingHp.max === 0) {
    chargingMoves.delete(activeEntry.id);
    return {
      action: { ...action, move: { ...action.move, skipped: true } },
      damage: createHpRange(0, 0),
      cumulativeDamage: state.cumulativeDamage,
      attackerHp: state.attackerHp,
      defenderHp: state.defenderHp,
      targetHp,
      targetMaxHp: maxHpById.get(targetEntry.id) ?? 0,
      isKo: false,
      activePokemonId: activeEntry.id,
      activePokemonLabel: activeEntry.label,
    };
  }

  const activeItem = heldItem(activeEntry);
  const moveFailure =
    state.currentField.isGravity &&
    ['Fly', 'Bounce', 'Sky Drop'].includes(action.move.name)
      ? `${action.move.name} failed because of Gravity`
      : action.move.name === 'Belch' &&
          !eatenBerries.has(activeEntry.id) &&
          !maybeEatenBerries.has(activeEntry.id)
        ? 'Belch failed because no Berry has been eaten'
        : action.move.name === 'Natural Gift' && !isBerry(activeItem)
          ? 'Natural Gift failed because no Berry is held'
          : action.move.name === 'Stuff Cheeks' &&
              (!isBerry(activeItem) || !canEat(activeEntry))
            ? 'Stuff Cheeks failed because the user cannot eat a held Berry'
            : action.move.name === 'Fling' &&
                (!activeItem || getFlingPower(activeItem, generation) === 0)
              ? 'Fling failed because the held item cannot be thrown'
              : action.move.name === 'Recycle' &&
                  (!recyclableItems.has(activeEntry.id) ||
                    (activeItem && !maybeConsumedItems.has(activeEntry.id)))
                ? 'Recycle failed because there is no consumed item to restore'
                : undefined;
  const wasFlinched = flinchedIds.delete(activeEntry.id);
  const pending = chargingMoves.get(activeEntry.id);
  const cannotMove = Boolean(action.move.skipped || moveFailure || wasFlinched);
  let phase: 'charging' | 'missed' | undefined;
  let resolvedStatus = false;
  let chargeBoost = 0;
  let chargeError: string | undefined;
  if (cannotMove) {
    if (pending && pending.turn < state.turn)
      chargingMoves.delete(activeEntry.id);
  } else if (pending) {
    if (pending.turn === state.turn) {
      chargeError = `${activeEntry.label} cannot finish ${pending.move.name} until the next turn.`;
    } else if (pending.move.name !== action.move.name) {
      chargeError = `${activeEntry.label} must finish ${pending.move.name}.`;
    } else {
      chargingMoves.delete(activeEntry.id);
      chargeBoost = pending.spaBoost ?? 0;
    }
  } else if (
    action.move.name === 'Sky Drop' &&
    !action.move.useZ &&
    !action.move.useMax
  ) {
    chargeError = 'Sky Drop is not yet supported in battle plans.';
  }
  if (chargeError) {
    return {
      action,
      damage: createHpRange(0, 0),
      cumulativeDamage: state.cumulativeDamage,
      attackerHp: state.attackerHp,
      defenderHp: state.defenderHp,
      targetHp,
      targetMaxHp: maxHpById.get(targetEntry.id) ?? 0,
      isKo: false,
      error: chargeError,
    };
  }
  if (!cannotMove && !pending && twoTurnMove(action.move)) {
    const ability = effectiveAbility(activeEntry);
    const weather = [ability, effectiveAbility(targetEntry)].some(
      (name) => name === 'Cloud Nine' || name === 'Air Lock',
    )
      ? undefined
      : state.currentField.weather;
    const herb =
      generation >= 4 &&
      activeItem === 'Power Herb' &&
      ability !== 'Klutz' &&
      !state.currentField.isMagicRoom;
    const immediate = herb || skipsChargeInWeather(action.move.name, weather);
    if (action.move.name === 'Skull Bash' && generation >= 2) {
      state.boostStat(
        activeEntry,
        'def',
        ability === 'Contrary' ? -1 : ability === 'Simple' ? 2 : 1,
      );
    }
    if (
      action.move.name === 'Meteor Beam' ||
      action.move.name === 'Electro Shot'
    ) {
      const before = state.getBoosts(activeEntry).spa ?? 0;
      state.boostStat(
        activeEntry,
        'spa',
        ability === 'Contrary' ? -1 : ability === 'Simple' ? 2 : 1,
      );
      chargeBoost = (state.getBoosts(activeEntry).spa ?? 0) - before;
    }
    if (herb && !skipsChargeInWeather(action.move.name, weather)) {
      markConsumed(activeEntry, true);
      stepEvents.push(`${activeEntry.label}: Power Herb was consumed`);
    }
    if (!immediate) {
      chargingMoves.set(activeEntry.id, {
        move: action.move,
        turn: state.turn,
        spaBoost: chargeBoost,
      });
      phase = 'charging';
      stepEvents.push(`${activeEntry.label}: charging ${action.move.name}`);
    }
  }
  if (
    !cannotMove &&
    !phase &&
    action.move.name === 'Geomancy' &&
    (pending || twoTurnMove(action.move))
  ) {
    for (const stat of ['spa', 'spd', 'spe'] as const) {
      const ability = effectiveAbility(activeEntry);
      state.boostStat(
        activeEntry,
        stat,
        ability === 'Contrary' ? -2 : ability === 'Simple' ? 4 : 2,
      );
    }
    resolvedStatus = true;
    stepEvents.push(`${activeEntry.label}: Geomancy raised its stats`);
  }
  const targetCharge = chargingMoves.get(targetEntry.id);
  const targetSemi =
    targetCharge && semiInvulnerability(targetCharge.move.name);
  const moveTarget = Generations.get(generation).moves.get(
    toID(action.move.name),
  )?.target;
  const targetsOpponent =
    !isKnownSelfTargetingMove(action.move.name) &&
    !['self', 'allySide', 'foeSide', 'all'].includes(moveTarget ?? '');
  let damageBasePower: number | undefined;
  if (
    !cannotMove &&
    !phase &&
    !resolvedStatus &&
    targetSemi &&
    targetsOpponent
  ) {
    const noGuard = [
      effectiveAbility(activeEntry),
      effectiveAbility(targetEntry),
    ].includes('No Guard');
    if (!noGuard && !hitsSemiInvulnerable(action.move.name, targetSemi)) {
      phase = 'missed';
      stepEvents.push(
        `${activeEntry.label}: ${action.move.name} missed ${targetEntry.label} during ${targetCharge.move.name}`,
      );
    } else if (doublesAgainstSemiInvulnerable(action.move.name, targetSemi)) {
      const id = toID(action.move.name);
      const power =
        state.currentField.moveBasePowers?.[id] ??
        Generations.get(generation).moves.get(id)?.basePower;
      if (!power) {
        return {
          action,
          damage: createHpRange(0, 0),
          cumulativeDamage: state.cumulativeDamage,
          attackerHp: state.attackerHp,
          defenderHp: state.defenderHp,
          targetHp,
          targetMaxHp: maxHpById.get(targetEntry.id) ?? 0,
          isKo: false,
          error: `Cannot determine ${action.move.name}'s power against ${targetCharge.move.name}.`,
        };
      }
      damageBasePower = power * 2;
    }
  }
  if (cannotMove || phase || resolvedStatus) {
    if (wasFlinched) {
      stepEvents.push(`${activeEntry.label}: flinched and could not move`);
    } else if (!action.move.skipped && moveFailure) {
      stepEvents.push(`${activeEntry.label}: ${moveFailure}`);
    }
    // No damage calc runs for these moves, so probe once to learn each side's max HP.
    for (const [entry, opponent] of [
      [activeEntry, targetEntry],
      [targetEntry, activeEntry],
    ] as const) {
      if (maxHpById.has(entry.id)) continue;
      const probe = buildBattleCalcBreakdowns({
        generation,
        attacker: opponent.combatant,
        defender: { ...entry.combatant, currentHp: getHp(entry).max },
        field: state.currentField,
        moves: [
          {
            ...action.move,
            name: opponent.moves[0]?.name || action.move.name || 'Tackle',
          },
        ],
      })[0];
      if (probe?.details) {
        maxHpById.set(entry.id, probe.details.defenderMaxHp);
        // An unset (0) HP means full health; resolve it to real HP so it doesn't display as 0.
        if (getHp(entry).max === 0) {
          hpById.set(
            entry.id,
            createHpRange(
              probe.details.defenderCurrentHp,
              probe.details.defenderCurrentHp,
            ),
          );
        }
      }
    }
    state.attackerHp = getHp(getActiveEntry('attacker')!);
    state.defenderHp = getHp(getActiveEntry('defender')!);
    return {
      action: wasFlinched
        ? { ...action, move: { ...action.move, skipped: true } }
        : action,
      flinched: wasFlinched || undefined,
      movePhase: phase,
      damage: createHpRange(0, 0),
      cumulativeDamage: state.cumulativeDamage,
      attackerHp: state.attackerHp,
      defenderHp: state.defenderHp,
      targetHp: getHp(targetEntry),
      targetMaxHp: maxHpById.get(targetEntry.id) ?? 0,
      isKo: false,
      activePokemonId: activeEntry.id,
      activePokemonLabel: activeEntry.label,
    };
  }
  const result = buildBattleCalcBreakdowns({
    generation,
    attacker: chargeBoost
      ? {
          ...liveCombatant(activeEntry, actingHp),
          boosts: {
            ...state.getBoosts(activeEntry),
            spa: (state.getBoosts(activeEntry).spa ?? 0) - chargeBoost,
          },
        }
      : liveCombatant(activeEntry, actingHp),
    defender: liveCombatant(targetEntry, targetHp),
    field:
      damageBasePower === undefined
        ? state.currentField
        : {
            ...state.currentField,
            moveBasePowers: {
              ...state.currentField.moveBasePowers,
              [toID(action.move.name)]: damageBasePower,
            },
          },
    moves: [action.move],
    skipIntimidate: true,
    attackerTypes: typeOverridesById.get(activeEntry.id),
    defenderTypes: typeOverridesById.get(targetEntry.id),
  })[0];

  if (!result || result.error || !result.details) {
    return {
      action,
      damageBasePower,
      damage: createHpRange(0, 0),
      cumulativeDamage: state.cumulativeDamage,
      attackerHp: state.attackerHp,
      defenderHp: state.defenderHp,
      targetHp: createHpRange(0, 0),
      targetMaxHp: 0,
      isKo: false,
      error: result?.error ?? 'Unable to calculate',
    };
  }

  const { details } = result;
  const belchMayFail =
    action.move.name === 'Belch' && maybeEatenBerries.has(activeEntry.id);
  if (belchMayFail) {
    stepEvents.push(
      `${activeEntry.label}: Belch may fail because the Berry may not have been eaten`,
    );
  }
  const itemMoveMayFail =
    maybeConsumedItems.has(activeEntry.id) &&
    (action.move.name === 'Natural Gift' || action.move.name === 'Fling');
  if (itemMoveMayFail) {
    stepEvents.push(
      `${activeEntry.label}: ${action.move.name} may fail because the item may already be consumed`,
    );
  }
  const resolvedTargetHp =
    targetHp.max === 0
      ? createHpRange(details.defenderCurrentHp, details.defenderCurrentHp)
      : targetHp;

  const damage = createHpRange(
    belchMayFail || itemMoveMayFail ? 0 : (details.possibleDamage[0] ?? 0),
    details.possibleDamage[details.possibleDamage.length - 1] ?? 0,
  );
  hpById.set(targetEntry.id, resolvedTargetHp);
  maxHpById.set(targetEntry.id, details.defenderMaxHp);
  if (!maxHpById.has(activeEntry.id)) {
    maxHpById.set(activeEntry.id, details.attackerMaxHp);
    // An unset (0) HP means full health; resolve it so it isn't mistaken for a KO.
    if (getHp(activeEntry).max === 0) {
      hpById.set(
        activeEntry.id,
        createHpRange(details.attackerMaxHp, details.attackerMaxHp),
      );
    }
  }

  // Resist berries are eaten while the incoming damage is being calculated.
  const targetItem = heldItem(targetEntry);
  if (
    targetItem &&
    details.defenderItemUsed === targetItem &&
    getBerryResistType(targetItem)
  ) {
    markConsumed(targetEntry, true);
    stepEvents.push(`${targetEntry.label}: ${targetItem} weakened the hit`);
    applyCheekPouch(targetEntry, true);
  }
  const hpBeforeDamage = getHp(targetEntry);
  const nextTargetHp = createHpRange(
    hpBeforeDamage.min - damage.max,
    hpBeforeDamage.max - damage.min,
  );

  if (isAttackerAction) {
    state.defenderHp = nextTargetHp;
  } else {
    state.attackerHp = nextTargetHp;
  }
  hpById.set(targetEntry.id, nextTargetHp);
  updateUnconsumedHp(targetEntry, (hp) =>
    createHpRange(hp.min - damage.max, hp.max - damage.min),
  );
  const statDrop = guaranteedMoveStatDrops[action.move.name];
  if (
    statDrop &&
    generation >= statDrop.generation &&
    damage.max > 0 &&
    nextTargetHp.max > 0 &&
    !action.move.useZ &&
    !action.move.useMax
  ) {
    applyMoveStatDrop(activeEntry, targetEntry, statDrop.stat);
  }
  if (
    generation !== 1 &&
    partialTrappingMoves.has(action.move.name) &&
    !action.move.useZ &&
    !action.move.useMax &&
    damage.max > 0 &&
    nextTargetHp.max > 0 &&
    !traps.has(targetEntry.id)
  ) {
    const gripClaw =
      heldItem(activeEntry) === 'Grip Claw' &&
      actingCombatant.ability !== 'Klutz' &&
      !state.currentField.isMagicRoom;
    const minTurns = gripClaw
      ? generation >= 5
        ? 7
        : 5
      : generation >= 5
        ? 4
        : 2;
    const maxTurns = gripClaw ? minTurns : 5;
    traps.set(targetEntry.id, {
      sourceId: activeEntry.id,
      move: action.move.name,
      minTurns: damage.min > 0 ? minTurns : 0,
      maxTurns,
    });
  }
  if (
    action.move.name === 'Fake Out' &&
    generation >= 3 &&
    damage.max > 0 &&
    nextTargetHp.max > 0 &&
    !['Inner Focus', 'Shield Dust'].includes(targetCombatant.ability ?? '')
  ) {
    flinchedIds.add(targetEntry.id);
  }
  applyBattlePlanDrain({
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
    currentField: state.currentField,
    heldItem,
    stepHealing,
  });
  applyBattlePlanMoveFieldEffects(
    state,
    action,
    activeEntry,
    targetEntry,
    targetCombatant,
    resolvedTargetHp,
    nextTargetHp,
  );
  state.cumulativeDamage = isAttackerAction
    ? createHpRange(
        state.cumulativeDamage.min + damage.min,
        state.cumulativeDamage.max + damage.max,
      )
    : state.cumulativeDamage;

  const hitBerry = applyBattlePlanHitBerry(state, berryEffects, {
    activeEntry,
    targetEntry,
    actingCombatant,
    targetCombatant,
    actingHp,
    damage,
    nextTargetHp,
    targetItem,
    details,
  });

  const maxRecoil = applyBattlePlanRecoil({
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
    ability: effectiveAbility(activeEntry),
    nextTargetHp,
  });

  applyBattlePlanItemMove(
    state,
    berryEffects,
    action,
    activeEntry,
    targetEntry,
    activeItem,
    damage,
  );

  eatHpBerry(targetEntry);
  if (
    maxRecoil > 0 ||
    hitBerry?.effect.kind === 'recoil' ||
    (details.drain && targetCombatant.ability === 'Liquid Ooze')
  ) {
    eatHpBerry(activeEntry);
  }
  if (isAttackerAction) {
    state.attackerHp = getHp(activeEntry);
    state.defenderHp = getHp(targetEntry);
  } else {
    state.attackerHp = getHp(targetEntry);
    state.defenderHp = getHp(activeEntry);
  }
  const inflicted = getInflictedStatus(
    generation,
    action.move.name,
    targetCombatant.types,
    statusById.get(targetEntry.id),
  );
  if (inflicted) {
    statusById.set(targetEntry.id, inflicted);
    toxicCounterById.set(targetEntry.id, 0);
    const cureItem = heldItem(targetEntry);
    if (canEat(targetEntry) && curesStatus(cureItem, inflicted)) {
      statusById.set(targetEntry.id, undefined);
      markConsumed(targetEntry, true);
      stepEvents.push(`${targetEntry.label}: ${cureItem} cured ${inflicted}`);
      applyCheekPouch(targetEntry, true);
    }
  }
  if (inflictsConfusion(action.move.name, targetCombatant.ability)) {
    const cureItem = heldItem(targetEntry);
    if (canEat(targetEntry) && curesConfusion(cureItem)) {
      markConsumed(targetEntry, true);
      stepEvents.push(`${targetEntry.label}: ${cureItem} cured confusion`);
      applyCheekPouch(targetEntry, true);
    }
  }
  state.attackerHp = getHp(getActiveEntry('attacker')!);
  state.defenderHp = getHp(getActiveEntry('defender')!);
  const finalTargetHp = getHp(targetEntry);

  return {
    action,
    damageBasePower,
    damage,
    cumulativeDamage: state.cumulativeDamage,
    attackerHp: state.attackerHp,
    defenderHp: state.defenderHp,
    targetHp: finalTargetHp,
    targetMaxHp: details.defenderMaxHp,
    isKo: nextTargetHp.max === 0,
    canKo: nextTargetHp.min === 0 && nextTargetHp.max > 0,
    activePokemonId: activeEntry.id,
    activePokemonLabel: activeEntry.label,
  };
}
