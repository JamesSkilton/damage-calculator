import type { normalizeCalcResult } from 'adapters/calcResult';

export interface BattleCalcMoveInput {
  name: string;
  isCrit: boolean;
  hits: number;
  useZ?: boolean;
  useMax?: boolean;
  isZ?: boolean;
  isMax?: boolean;
  isStellarFirstUse: boolean;
  timesUsed: number;
  timesUsedWithMetronome?: number;
}

export interface BattleCalcKoBreakdownEntry {
  hits: number;
  label: string;
  /** Chance (0-1) that this attack KOs on exactly this hit count. */
  chance: number;
}

export interface BattleCalcDetails {
  percentRange: { min: number; max: number };
  averageDamage: number;
  averagePercent: number;
  possibleDamage: readonly number[];
  /** All raw damage rolls (including duplicates), sorted ascending. */
  allDamageRolls: readonly number[];
  /** Unique damage values paired with how many of the raw rolls produced them. */
  damageRollFrequency: readonly { damage: number; count: number }[];
  koBreakdown: readonly BattleCalcKoBreakdownEntry[];
  isCritOhko: boolean;
  /** Defender's max HP stat, for rendering damage against their HP bar. */
  defenderMaxHp: number;
  /** Defender's current HP (accounts for any prior damage/field state). */
  defenderCurrentHp: number;
  /** Attacker's max HP stat, for recoil from berries like Jaboca and Rowap. */
  attackerMaxHp: number;
  drain?: readonly [number, number];
  drainHitDamage?: readonly { min: number; max: number }[];
  recoil?: readonly [number, number];
  struggleRecoil: boolean;
  mindBlownRecoil: boolean;
  moveCategory: string;
  /** The move is more than neutral against the defender's types. */
  isSuperEffective: boolean;
  /** Item that changed the damage (e.g. a resist berry), as reported by the calc. */
  defenderItemUsed?: string;
}

export type BattleCalcBreakdown =
  | {
      slotIndex: number;
      label: string;
      result: ReturnType<typeof normalizeCalcResult>;
      details?: BattleCalcDetails;
      error?: never;
    }
  | {
      slotIndex: number;
      label: string;
      error: string;
      result?: never;
      details?: never;
    };
