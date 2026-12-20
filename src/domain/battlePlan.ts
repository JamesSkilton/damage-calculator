import type { BattleCombatant } from './combatant';
import type { BattleField } from './field';
import type {
  BattleStatBoosts,
  BattleStatusName,
  BattleTerrain,
  BattleWeather,
} from './shared';

export type BattlePlanActor = 'attacker' | 'defender';

export interface BattlePlanMove {
  name: string;
  /** Optional accuracy metadata for warning-only output; accuracy never affects simulation. */
  accuracy?: number | true;
  isCrit: boolean;
  hits: number;
  useZ?: boolean;
  useMax?: boolean;
  isStellarFirstUse: boolean;
  timesUsed: number;
  timesUsedWithMetronome?: number;
  /** Move was preselected by the AI and should track matchup changes. */
  aiSuggested?: boolean;
  /** The Pokémon does nothing this action (asleep, frozen, fully paralysed, flinched…). */
  skipped?: boolean;
}

export interface BattlePlanMoveAction {
  id: string;
  actor: BattlePlanActor;
  type: 'move';
  pokemonId?: string;
  move: BattlePlanMove;
}

export interface BattlePlanSwitchAction {
  id: string;
  actor: BattlePlanActor;
  type: 'switch';
  targetPokemonId: string;
}

/**
 * Mid-plan correction from the real battle. Omitted fields are left unchanged;
 * `'none'` clears a status, weather or terrain.
 */
export interface BattlePlanStateAction {
  id: string;
  /** Side whose active Pokémon the HP and status apply to. */
  actor: BattlePlanActor;
  type: 'state';
  /** Created by the turn bar's HP/stat controls; rendered there instead of as a step card. */
  source?: 'turn';
  hp?: number;
  status?: BattleStatusName | 'none';
  weather?: BattleWeather | 'none';
  terrain?: BattleTerrain | 'none';
  /** Absolute stat stages (-6..6) to set on the active Pokémon; unlisted stats are unchanged. Reset on switch-out. */
  boosts?: BattleStatBoosts;
  /** Item assignments made at this point in the plan, indexed by attacker roster ID. */
  itemChanges?: Readonly<Record<string, string | undefined>>;
}

/** Applies end-of-turn residual effects to both active Pokémon. */
export interface BattlePlanEndTurnAction {
  id: string;
  actor: BattlePlanActor;
  type: 'end-turn';
  /** Closes a forced post-KO switch: no residual damage, since the turn's end already happened. */
  replacement?: boolean;
}

export type BattlePlanAction =
  | BattlePlanMoveAction
  | BattlePlanSwitchAction
  | BattlePlanStateAction
  | BattlePlanEndTurnAction;

export interface BattlePlanResidual {
  label: string;
  damage: number;
  maxHp: number;
  sources: string[];
  parts: { source: string; amount: number; berry?: boolean }[];
}

export interface BattlePlanRosterEntry {
  id: string;
  label: string;
  source: string;
  combatant: BattleCombatant;
  moves: readonly BattlePlanMove[];
}

export interface BattlePlanHpRange {
  min: number;
  max: number;
}

/** `maybe-consumed`: eaten on some damage rolls but not all of them. */
export type BattlePlanItemState = 'held' | 'maybe-consumed' | 'consumed';

/** Persistent condition of one party member between battles. */
export interface BattlePlanPartyMemberState {
  hp: BattlePlanHpRange;
  maxHp?: number;
  status?: BattleStatusName;
  item?: string;
  itemState: BattlePlanItemState;
  unconsumedHp?: { alive?: BattlePlanHpRange; fainted: boolean };
}

export type BattlePlanPartyState = Readonly<
  Record<string, BattlePlanPartyMemberState>
>;

export interface BattlePlanHealing {
  pokemonId: string;
  source: string;
  amount: BattlePlanHpRange;
}

export interface BattlePlanStepResult {
  action: BattlePlanAction;
  damage: BattlePlanHpRange;
  cumulativeDamage: BattlePlanHpRange;
  attackerHp: BattlePlanHpRange;
  defenderHp: BattlePlanHpRange;
  targetHp: BattlePlanHpRange;
  targetMaxHp: number;
  isKo: boolean;
  /** Some damage roll knocks the target out, but not every roll. */
  canKo?: boolean;
  /** End-of-turn damage taken (or healed, if negative) by each active Pokémon. */
  residual?: Record<BattlePlanActor, BattlePlanResidual>;
  /** Field and per-Pokémon statuses in effect after this step. */
  field: BattleField;
  statuses: Readonly<Record<string, BattleStatusName | undefined>>;
  /** Held item state per roster id (only for Pokémon holding one) after this step. */
  items: Readonly<Record<string, BattlePlanItemState>>;
  /** Item names at this step, including items consumed during the battle. */
  heldItems: Readonly<Record<string, string | undefined>>;
  /** Whether each Pokémon has eaten a Berry, including uncertain damage-roll outcomes. */
  eatenBerries: Readonly<Record<string, 'yes' | 'maybe'>>;
  /** Pokémon whose Unburden speed boost is active after this step. */
  unburdenActive: Readonly<Record<string, boolean>>;
  /** Item activations during this step, e.g. "Sitrus Berry restored 28 HP". */
  itemEvents: readonly string[];
  /** HP restored during this step, including conditional healing. */
  healing: readonly BattlePlanHealing[];
  /** Stat stages per roster id in effect after this step. */
  boosts: Readonly<Record<string, BattleStatBoosts>>;
  /** Current types per roster id, including in-battle type changes. */
  types: Readonly<Record<string, BattleCombatant['types']>>;
  /** Max HP of each side's active Pokémon once known (0 until a calculation reveals it). */
  maxHp: Readonly<Record<BattlePlanActor, number>>;
  activePokemonId?: string;
  activePokemonLabel?: string;
  /** This action was prevented by flinching. */
  flinched?: boolean;
  /** Ongoing two-turn moves, keyed by Pokémon ID. */
  chargingMoves: Readonly<Record<string, BattlePlanMove>>;
  /** The move charged or missed a semi-invulnerable target instead of dealing damage. */
  movePhase?: 'charging' | 'missed';
  /** Effective move power for a hit against a semi-invulnerable target. */
  damageBasePower?: number;
  error?: string;
}

export interface BattlePlanInput {
  generation: BattleCombatant['generation'];
  attacker: BattleCombatant;
  defender: BattleCombatant;
  field: BattleField;
  actions: readonly BattlePlanAction[];
  attackerRoster?: readonly BattlePlanRosterEntry[];
  defenderRoster?: readonly BattlePlanRosterEntry[];
  attackerRosterId?: string;
  defenderRosterId?: string;
  /** Party condition from a preceding battle without a healing break. */
  initialPartyState?: BattlePlanPartyState;
}
