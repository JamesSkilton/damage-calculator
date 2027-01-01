import type { BattlePlanAction, BattlePlanActor } from 'domain/battlePlan';

export function replaceActivePokemonInPlanSegment(
  actions: readonly BattlePlanAction[],
  actor: BattlePlanActor,
  initialPokemonId: string,
  replacementPokemonId: string,
): BattlePlanAction[] {
  const lastSwitchIndex = actions.reduce(
    (last, action, index) =>
      action.actor === actor && action.type === 'switch' ? index : last,
    -1,
  );
  const firstIndex = lastSwitchIndex >= 0 ? lastSwitchIndex + 1 : 0;
  const lastSwitch =
    lastSwitchIndex >= 0 ? actions[lastSwitchIndex] : undefined;
  const switchPokemonId =
    lastSwitch?.type === 'switch'
      ? lastSwitch.targetPokemonId
      : initialPokemonId;
  let currentPokemonId = switchPokemonId;

  for (let index = firstIndex; index < actions.length; index++) {
    const action = actions[index];
    if (action.actor === actor && action.type === 'move') {
      currentPokemonId = action.pokemonId ?? currentPokemonId;
    }
  }

  const next = [...actions];
  const replaceSwitchTarget =
    lastSwitch?.type === 'switch' &&
    lastSwitch.targetPokemonId === currentPokemonId;

  if (replaceSwitchTarget && lastSwitch?.type === 'switch') {
    next[lastSwitchIndex] = {
      ...lastSwitch,
      targetPokemonId: replacementPokemonId,
    };
  }

  let activePokemonId = switchPokemonId;
  for (let index = firstIndex; index < next.length; index++) {
    const action = next[index];
    if (action.actor !== actor || action.type !== 'move') continue;

    const actionPokemonId = action.pokemonId ?? activePokemonId;
    if (
      actionPokemonId === currentPokemonId ||
      (actionPokemonId === replacementPokemonId &&
        activePokemonId === replacementPokemonId)
    ) {
      next[index] = { ...action, pokemonId: replacementPokemonId };
      activePokemonId = replacementPokemonId;
    } else {
      activePokemonId = actionPokemonId;
    }
  }

  return next;
}
