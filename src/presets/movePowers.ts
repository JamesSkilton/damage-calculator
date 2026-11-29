import type { BattleGeneration } from 'domain/index';
import { Generations } from '../calc-runtime/core/data';
import { toID } from '../calc-runtime/core/util';

export interface MovePowerOverride {
  generation: BattleGeneration;
  move: string;
  basePower: number;
}

export const MAX_MOVE_POWER = 1000;
export const MAX_MOVE_POWER_ENTRIES = 2000;

export const RUN_AND_BUN_MOVE_POWERS: readonly MovePowerOverride[] = [
  { generation: 9, move: 'Absorb', basePower: 40 },
  { generation: 9, move: 'Astonish', basePower: 40 },
  { generation: 9, move: 'Charge Beam', basePower: 40 },
  { generation: 9, move: 'Frustration', basePower: 102 },
  { generation: 9, move: 'Lick', basePower: 40 },
  { generation: 9, move: 'Mega Drain', basePower: 60 },
  { generation: 9, move: 'Misty Explosion', basePower: 200 },
  { generation: 9, move: 'Octazooka', basePower: 80 },
  { generation: 9, move: 'Return', basePower: 102 },
];

export function movePowerKey(generation: number, move: string): string {
  return `${generation}|${toID(move)}`;
}

export function movePowerMap(
  entries: readonly MovePowerOverride[],
  generation: BattleGeneration,
): Readonly<Record<string, number>> {
  return Object.fromEntries(
    entries
      .filter((entry) => entry.generation === generation)
      .map((entry) => [toID(entry.move), entry.basePower]),
  );
}

export function validateMovePowerEntries(value: unknown): {
  entries: MovePowerOverride[];
  messages: string[];
} {
  if (!Array.isArray(value))
    return { entries: [], messages: ['movePowers must be an array.'] };
  if (value.length > MAX_MOVE_POWER_ENTRIES) {
    return {
      entries: [],
      messages: [
        `At most ${MAX_MOVE_POWER_ENTRIES} move overrides are allowed.`,
      ],
    };
  }
  const entries: MovePowerOverride[] = [];
  const messages: string[] = [];
  const seen = new Set<string>();
  value.forEach((raw, index) => {
    const problems: string[] = [];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      messages.push(`Entry ${index + 1}: expected an object.`);
      return;
    }
    const { generation, move, basePower } = raw as Record<string, unknown>;
    if (
      typeof generation !== 'number' ||
      !Number.isInteger(generation) ||
      generation < 1 ||
      generation > 9
    ) {
      problems.push('generation must be an integer from 1 to 9.');
    }
    const known =
      typeof generation === 'number' &&
      Number.isInteger(generation) &&
      generation >= 1 &&
      generation <= 9 &&
      typeof move === 'string' &&
      move.length <= 100
        ? Generations.get(generation as BattleGeneration).moves.get(toID(move))
        : undefined;
    if (!known || known.category === 'Status')
      problems.push('move must be a known damaging move in that generation.');
    if (
      typeof basePower !== 'number' ||
      !Number.isInteger(basePower) ||
      basePower < 1 ||
      basePower > MAX_MOVE_POWER
    ) {
      problems.push(
        `basePower must be an integer from 1 to ${MAX_MOVE_POWER}.`,
      );
    }
    if (known && typeof generation === 'number') {
      const key = movePowerKey(generation, known.name);
      if (seen.has(key))
        problems.push(
          `${known.name} appears more than once for Gen ${generation}.`,
        );
      seen.add(key);
    }
    if (
      problems.length === 0 &&
      known &&
      typeof generation === 'number' &&
      typeof basePower === 'number'
    ) {
      entries.push({
        generation: generation as BattleGeneration,
        move: known.name,
        basePower,
      });
    }
    messages.push(
      ...problems.map((message) => `Entry ${index + 1}: ${message}`),
    );
  });
  return { entries, messages };
}
