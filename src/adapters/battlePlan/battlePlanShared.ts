import type {
  BattlePlanHpRange,
  BattlePlanStepResult,
} from 'domain/battlePlan';

export interface BattlePlanTrap {
  sourceId: string;
  move: string;
  minTurns: number;
  maxTurns: number;
}

export type ResolvedBattlePlanStep = Omit<
  BattlePlanStepResult,
  | 'field'
  | 'statuses'
  | 'items'
  | 'heldItems'
  | 'eatenBerries'
  | 'unburdenActive'
  | 'boosts'
  | 'types'
  | 'maxHp'
  | 'itemEvents'
  | 'healing'
  | 'chargingMoves'
>;

export function createHpRange(min: number, max: number): BattlePlanHpRange {
  return { min: Math.max(0, min), max: Math.max(0, max) };
}

export const signed = (value: number) => (value > 0 ? `+${value}` : `${value}`);
