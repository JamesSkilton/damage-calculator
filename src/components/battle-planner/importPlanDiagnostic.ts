import { simulateBattlePlan } from 'adapters/battlePlan';
import type { FullAutoPlanInput } from 'adapters/autoPlan';
import type {
  BattleCombatant,
  BattlePlanAction,
  BattlePlanRosterEntry,
} from 'domain/index';

export type DiagnosticLine = 'current' | 'auto';

export interface ImportedPlanDiagnostic {
  fightName?: string;
  input: FullAutoPlanInput;
  attacker: BattleCombatant;
  defender: BattleCombatant;
  actions: BattlePlanAction[];
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return value;
}

function validateMove(value: unknown, label: string) {
  const move = object(value, label);
  if (
    typeof move.name !== 'string' ||
    typeof move.isCrit !== 'boolean' ||
    !Number.isInteger(move.hits) ||
    Number(move.hits) < 1 ||
    typeof move.isStellarFirstUse !== 'boolean' ||
    !Number.isInteger(move.timesUsed) ||
    Number(move.timesUsed) < 1
  ) {
    throw new Error(`Invalid ${label.toLowerCase()}.`);
  }
}

function roster(value: unknown, label: string): BattlePlanRosterEntry[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${label} must contain at least one Pokémon.`);
  }
  const ids = new Set<string>();
  for (const [index, raw] of value.entries()) {
    const entry = object(raw, `${label} entry ${index + 1}`);
    const id = requiredString(entry.id, 'Pokémon ID');
    if (ids.has(id)) throw new Error(`Duplicate Pokémon ID: ${id}.`);
    ids.add(id);
    requiredString(entry.label, 'Pokémon label');
    requiredString(entry.source, 'Pokémon source');
    const combatant = object(entry.combatant, 'Pokémon');
    requiredString(combatant.species, 'Pokémon species');
    requiredString(combatant.name, 'Pokémon name');
    requiredString(combatant.nature, 'Pokémon nature');
    if (
      !Number.isFinite(combatant.level) ||
      !Number.isFinite(combatant.currentHp) ||
      !Array.isArray(combatant.types) ||
      combatant.types.length < 1 ||
      combatant.types.length > 2 ||
      combatant.types.some((type: unknown) => typeof type !== 'string') ||
      !Array.isArray(combatant.moves) ||
      combatant.moves.some((move: unknown) => typeof move !== 'string') ||
      !Array.isArray(entry.moves)
    ) {
      throw new Error(`Incomplete Pokémon data for ${id}.`);
    }
    for (const [label, stats] of [
      ['IVs', combatant.ivs],
      ['EVs', combatant.evs],
    ] as const) {
      const values = object(stats, `Pokémon ${label}`);
      if (
        ['hp', 'atk', 'def', 'spa', 'spd', 'spe'].some(
          (stat) => !Number.isFinite(values[stat]),
        )
      )
        throw new Error(`Invalid Pokémon ${label} for ${id}.`);
    }
    object(combatant.boosts, 'Pokémon boosts');
    for (const move of entry.moves) {
      validateMove(move, 'Roster move');
    }
  }
  return value as BattlePlanRosterEntry[];
}

function actions(
  value: unknown,
  attackerRoster: readonly BattlePlanRosterEntry[],
  defenderRoster: readonly BattlePlanRosterEntry[],
): BattlePlanAction[] {
  if (!Array.isArray(value)) throw new Error('The plan has no action list.');
  const ids = new Set<string>();
  for (const [index, raw] of value.entries()) {
    const action = object(raw, `Action ${index + 1}`);
    const id = requiredString(action.id, 'Action ID');
    if (ids.has(id)) throw new Error(`Duplicate action ID: ${id}.`);
    ids.add(id);
    if (action.actor !== 'attacker' && action.actor !== 'defender')
      throw new Error(`Invalid actor in action ${index + 1}.`);
    const side = action.actor === 'attacker' ? attackerRoster : defenderRoster;
    if (action.type === 'move') {
      validateMove(action.move, `Action ${index + 1} move`);
      if (
        action.pokemonId !== undefined &&
        !side.some((entry) => entry.id === action.pokemonId)
      )
        throw new Error(`Unknown Pokémon in action ${index + 1}.`);
    } else if (action.type === 'switch') {
      if (!side.some((entry) => entry.id === action.targetPokemonId))
        throw new Error(`Unknown switch target in action ${index + 1}.`);
    } else if (action.type !== 'end-turn' && action.type !== 'state') {
      throw new Error(`Unknown type in action ${index + 1}.`);
    }
  }
  return value as BattlePlanAction[];
}

export function importPlanDiagnostic(
  text: string,
  line: DiagnosticLine,
): ImportedPlanDiagnostic {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('The summary is not valid JSON.');
  }
  const summary = object(parsed, 'Summary');
  if (summary.format !== 'battle-plan-diagnostic-v1')
    throw new Error('This is not a supported battle plan summary.');
  const battle = object(summary.currentBattle, 'Current battle');
  const attempt =
    line === 'auto'
      ? object(summary.lastAutoPlan, 'Last auto plan')
      : undefined;
  const result = attempt
    ? object(attempt.result, 'Last auto plan result')
    : undefined;
  const rawInput = object(
    attempt ? attempt.input : battle.input,
    'Battle input',
  );
  if (
    !Number.isInteger(rawInput.generation) ||
    Number(rawInput.generation) < 1 ||
    Number(rawInput.generation) > 9 ||
    typeof rawInput.useRunAndBunAi !== 'boolean'
  )
    throw new Error('Invalid battle generation or AI setting.');
  const field = object(rawInput.field, 'Battle field');
  object(field.attackerSide, 'Attacker field');
  object(field.defenderSide, 'Defender field');
  if (
    field.generation !== rawInput.generation ||
    (field.gameType !== 'Singles' && field.gameType !== 'Doubles')
  )
    throw new Error('Invalid battle field generation or game type.');
  if (
    rawInput.safety !== undefined &&
    rawInput.safety !== 'any' &&
    rawInput.safety !== 'no-death' &&
    rawInput.safety !== 'crit-safe'
  )
    throw new Error('Invalid auto-plan safety setting.');
  if (rawInput.opponentMoves !== undefined) {
    const selection = object(rawInput.opponentMoves, 'Opponent move setting');
    if (
      (selection.mode !== 'most-likely' && selection.mode !== 'threshold') ||
      (selection.mode === 'threshold' &&
        (typeof selection.minimumPercent !== 'number' ||
          !Number.isFinite(selection.minimumPercent) ||
          selection.minimumPercent < 0 ||
          selection.minimumPercent > 100)) ||
      !rawInput.useRunAndBunAi
    )
      throw new Error('Invalid opponent move probability setting.');
  }
  for (const key of [
    'beamWidth',
    'counterCandidateLimit',
    'searchNodeBudget',
  ]) {
    if (
      rawInput[key] !== undefined &&
      (!Number.isSafeInteger(rawInput[key]) || Number(rawInput[key]) < 1)
    )
      throw new Error(`Invalid ${key}.`);
  }
  if (
    rawInput.lockStartingAttacker !== undefined &&
    typeof rawInput.lockStartingAttacker !== 'boolean'
  )
    throw new Error('Invalid starting-lead setting.');
  if (
    rawInput.searchCounterSwitches !== undefined &&
    typeof rawInput.searchCounterSwitches !== 'boolean'
  )
    throw new Error('Invalid counter-switch search setting.');
  if (rawInput.availableItems !== undefined) {
    if (!Array.isArray(rawInput.availableItems))
      throw new Error('Invalid available items.');
    for (const item of rawInput.availableItems) {
      const entry = object(item, 'Available item');
      requiredString(entry.name, 'Item name');
      if (!Number.isSafeInteger(entry.quantity) || Number(entry.quantity) < 0)
        throw new Error('Invalid item quantity.');
    }
  }
  const attackerRoster = roster(rawInput.attackerRoster, 'Attacker roster');
  const defenderRoster = roster(rawInput.defenderRoster, 'Defender roster');
  if (
    rawInput.futureDefenderRoster !== undefined &&
    !Array.isArray(rawInput.futureDefenderRoster)
  )
    throw new Error('Invalid future defender roster.');
  if (
    Array.isArray(rawInput.futureDefenderRoster) &&
    rawInput.futureDefenderRoster.length
  )
    roster(rawInput.futureDefenderRoster, 'Future defender roster');
  let attackerId = requiredString(
    rawInput.attackerRosterId,
    'Starting attacker',
  );
  const defenderId = requiredString(
    rawInput.defenderRosterId,
    'Starting defender',
  );
  if (result?.startingAttackerId !== undefined)
    attackerId = requiredString(
      result.startingAttackerId,
      'Auto-plan starting attacker',
    );
  if (!attackerRoster.some((entry) => entry.id === attackerId))
    throw new Error('The starting attacker is missing from the roster.');
  if (!defenderRoster.some((entry) => entry.id === defenderId))
    throw new Error('The starting defender is missing from the roster.');
  let restoredRoster = attackerRoster;
  if (result?.itemChanges !== undefined) {
    const changes = object(result.itemChanges, 'Auto-plan item changes');
    for (const [id, item] of Object.entries(changes)) {
      if (
        !attackerRoster.some((entry) => entry.id === id) ||
        (item !== null && typeof item !== 'string')
      )
        throw new Error(`Invalid item change for ${id}.`);
    }
    restoredRoster = attackerRoster.map((entry) =>
      Object.hasOwn(changes, entry.id)
        ? {
            ...entry,
            combatant: {
              ...entry.combatant,
              item: (changes[entry.id] as string | null) ?? undefined,
            },
          }
        : entry,
    );
  }
  const restoredActions = actions(
    result ? result.actions : battle.actions,
    restoredRoster,
    defenderRoster,
  );
  const input: FullAutoPlanInput = {
    ...(rawInput as Partial<FullAutoPlanInput>),
    generation: rawInput.generation as FullAutoPlanInput['generation'],
    field: rawInput.field as FullAutoPlanInput['field'],
    useRunAndBunAi: rawInput.useRunAndBunAi,
    attackerRoster: restoredRoster,
    defenderRoster,
    attackerRosterId: attackerId,
    defenderRosterId: defenderId,
  };
  const attacker = restoredRoster.find(
    (entry) => entry.id === attackerId,
  )!.combatant;
  const defender = defenderRoster.find(
    (entry) => entry.id === defenderId,
  )!.combatant;
  try {
    simulateBattlePlan({
      ...input,
      attacker,
      defender,
      actions: restoredActions,
    });
  } catch (error) {
    throw new Error(
      `The battle could not be restored: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const fightName = attempt?.fightName ?? summary.fightName;
  if (fightName !== undefined && typeof fightName !== 'string')
    throw new Error('Invalid fight name.');
  return { fightName, input, attacker, defender, actions: restoredActions };
}
