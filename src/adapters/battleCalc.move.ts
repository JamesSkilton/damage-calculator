import type { BattleGeneration, BattleMove } from 'domain/index';
import type { BattleCalcMoveInput } from './battleCalc.types';

function getMoveToggle(
  move: BattleCalcMoveInput | BattleMove,
  key: 'useZ' | 'useMax',
): boolean {
  const input = move as Partial<BattleCalcMoveInput>;
  return key === 'useZ'
    ? Boolean(input.useZ ?? move.isZ)
    : Boolean(input.useMax ?? move.isMax);
}

export function formatMoveLabel(move: BattleCalcMoveInput): string {
  const labels: string[] = [];
  const isZ = getMoveToggle(move, 'useZ');
  const isMax = getMoveToggle(move, 'useMax');

  if (move.isCrit) labels.push('Crit');
  if (isZ) labels.push('Z');
  if (isMax) labels.push('Max');
  if (move.isStellarFirstUse) labels.push('Stellar');
  if (move.hits > 1) labels.push(`${move.hits} hits`);
  if (move.timesUsed > 1) labels.push(`Used ${move.timesUsed}x`);

  return labels.length > 0 ? `${move.name} · ${labels.join(' · ')}` : move.name;
}

export function createRuntimeMove(
  generation: BattleGeneration,
  move: BattleCalcMoveInput | BattleMove,
): BattleMove {
  const source = move as Partial<BattleMove>;

  return {
    generation,
    name: move.name,
    basePower: source.basePower ?? 0,
    type: source.type ?? 'Normal',
    category: source.category ?? 'Status',
    flags: source.flags ?? {},
    target: source.target ?? 'any',
    priority: source.priority ?? 0,
    hits: move.hits || 1,
    isCrit: !!move.isCrit,
    isZ: getMoveToggle(move, 'useZ'),
    isMax: getMoveToggle(move, 'useMax'),
    isStellarFirstUse: !!move.isStellarFirstUse,
    timesUsed: move.timesUsed || 1,
    timesUsedWithMetronome: move.timesUsedWithMetronome,
    hasCrashDamage: source.hasCrashDamage ?? false,
    mindBlownRecoil: source.mindBlownRecoil ?? false,
    struggleRecoil: source.struggleRecoil ?? false,
    breaksProtect: source.breaksProtect ?? false,
    ignoreDefensive: source.ignoreDefensive ?? false,
    multiaccuracy: source.multiaccuracy ?? false,
    recoil: source.recoil,
    drain: source.drain,
    secondaries: source.secondaries,
    self: source.self,
  };
}
