import type {
  BattleCombatant,
  BattleField,
  BattleGeneration,
  BattleMove,
} from 'domain/index';

export interface CalcRuntimeInput {
  generation: BattleGeneration;
  attacker: BattleCombatant;
  defender: BattleCombatant;
  attackerTypes?: BattleCombatant['types'];
  defenderTypes?: BattleCombatant['types'];
  move: BattleMove;
  field: BattleField;
  skipIntimidate?: boolean;
}
