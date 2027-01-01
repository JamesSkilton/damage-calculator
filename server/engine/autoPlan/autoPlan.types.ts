import type {
  BattleCombatant,
  BattleField,
  BattleGeneration,
} from 'domain/index';
import type {
  BattlePlanAction,
  BattlePlanInput,
  BattlePlanMove,
  BattlePlanPartyState,
  BattlePlanRosterEntry,
} from 'domain/battlePlan';

/** An item in the player's bag that the planner may hand to a party member. */
export interface AvailableItem {
  name: string;
  quantity: number;
}

export type AutoPlanOpponentMoves =
  { mode: 'most-likely' } | { mode: 'threshold'; minimumPercent: number };

export interface AutoPlanInput {
  generation: BattleGeneration;
  attacker: BattleCombatant;
  defender: BattleCombatant;
  field: BattleField;
  attackerRoster: readonly BattlePlanRosterEntry[];
  defenderRoster: readonly BattlePlanRosterEntry[];
  attackerRosterId: string;
  defenderRosterId: string;
  attackerMoves: readonly BattlePlanMove[];
  defenderMoves: readonly BattlePlanMove[];
  /** Rank defender moves with the Run & Bun AI; otherwise rank by damage. */
  useRunAndBunAi: boolean;
  /** Risk the plan may take with fainting. Defaults to `any`. */
  safety?: AutoPlanSafety;
  /** Override the no-death tier's predicted opponent responses. */
  opponentMoves?: AutoPlanOpponentMoves;
  /** Whether the attacker is on its first turn after switching in. Defaults to true. */
  attackerFirstTurnOut?: boolean;
  /** Whether the defender is on its first turn after switching in. Defaults to true. */
  defenderFirstTurnOut?: boolean;
  /** Existing Choice lock on the active attacker, if it has already used a move. */
  attackerLockedMove?: string;
  /** Party condition carried into a continued fight. */
  initialPartyState?: BattlePlanPartyState;
  /** HP distributions carried by the whole-battle search. */
  initialHpDistribution?: ReadonlyMap<string, AutoPlanHpDistribution>;
  /** Prefer remaining HP when ranking isolated matchup lines. Defaults to true. */
  preferRemainingHp?: boolean;
  /** Also offer a short safe attack line that stops before the knockout so the caller can switch out. */
  allowChip?: boolean;
  /** Replay the battle history before testing this matchup's continuation. */
  simulationHistory?: BattlePlanInput;
  /** Items the player owns. When given, only these (and the held item) are tried; otherwise a generic shortlist is. */
  availableItems?: readonly AvailableItem[];
}

export interface FullAutoPlanInput {
  generation: BattleGeneration;
  field: BattleField;
  attackerRoster: readonly BattlePlanRosterEntry[];
  defenderRoster: readonly BattlePlanRosterEntry[];
  attackerRosterId: string;
  defenderRosterId: string;
  useRunAndBunAi: boolean;
  initialPartyState?: BattlePlanPartyState;
  /** Keep the supplied lead when it remains alive. */
  lockStartingAttacker?: boolean;
  /** Risk the plan may take with fainting. Defaults to `any`. */
  safety?: AutoPlanSafety;
  /** Override the no-death tier's predicted opponent responses. */
  opponentMoves?: AutoPlanOpponentMoves;
  /** Items available for pre-battle assignment; bag items are not used mid-fight. */
  availableItems?: readonly AvailableItem[];
  /** Next trainer's roster for pre-battle item lookahead in continued sequences. */
  futureDefenderRoster?: readonly BattlePlanRosterEntry[];
  /** Number of distinct whole-battle states to keep between opponent turns. Defaults to 3. */
  beamWidth?: number;
  /** Initial number of counter candidates per opponent, before expanding the search. Defaults to 3. */
  counterCandidateLimit?: number;
  /** Explore potential pivots that can bring a counter into the matchup. */
  searchCounterSwitches?: boolean;
  /** Maximum nodes for a full-width whole-battle search. Defaults to 1500. */
  searchNodeBudget?: number;
  /** Completed actions in the current battle, to retain and continue from. */
  continuationActions?: readonly BattlePlanAction[];
  /** Allow adding party members and assigning items after the entered actions. */
  allowContinuationSetupChanges?: boolean;
}

export interface AutoPlanProgress {
  message: string;
  completed: number;
  skipped: number;
  total: number;
}

/**
 * How much risk to the attacker's Pokémon a plan may take:
 * - `any`: top predicted move; damage-roll faints are allowed.
 * - `no-death`: top three predicted moves; every damage roll must survive.
 * - `crit-safe`: every legal move, critical hits, and conservative speed ties.
 */
export type AutoPlanSafety = 'any' | 'no-death' | 'crit-safe';

export type AutoPlanOutcome = 'guaranteed-ko' | 'risky-ko' | 'no-ko';

export interface AutoPlanResult {
  actions: BattlePlanAction[];
  /** Item the attacker should hold for this line (undefined means no item). */
  attackerItem: string | undefined;
  outcome: AutoPlanOutcome;
  turns: number;
  notes: string[];
  /** Held items the plan changes per party member (roster id → item, undefined for none). */
  itemChanges: Record<string, string | undefined>;
  /** Party member the full plan leads with. */
  startingAttackerId?: string;
  /** Structured search trace for the considered choices and their outcomes. */
  decisionTrace?: AutoPlanDecisionTraceEntry[];
  /** Initial pairwise estimates used to derive safe answer sets. */
  matchupMatrix?: Readonly<
    Record<string, Readonly<Record<string, AutoPlanMatchupEstimate>>>
  >;
  /** Player roster IDs that can beat each opponent under the current safety tier. */
  answerSets?: Readonly<Record<string, readonly string[]>>;
  /** Opponent with the fewest safe answers, usually the ace. */
  bossOpponentId?: string;
  /** Strongest safety tier actually satisfied by the returned line. */
  safetyTierAchieved?: AutoPlanSafety;
  /** Opponents not yet defeated by a whole-battle plan. */
  remainingOpponentIds?: readonly string[];
  /** Specific opposing moves/rolls that can cause a faint in a risk-tier plan. */
  riskSources?: readonly string[];
  /** Estimated chance that at least one party member faints from rolls and critical hits. */
  estimatedFaintProbability?: number;
  /** Conditional response policy for plans that branch on predicted moves. */
  conditionalPlan?: AutoPlanConditionalPlan;
}

export interface AutoPlanConditionalPlan {
  turn: number;
  attackerMove: string;
  responses: readonly {
    opponentMove: string;
    actions: readonly BattlePlanAction[];
    next?: AutoPlanConditionalPlan;
  }[];
}

export interface AutoPlanMatchupEstimate {
  turnsToKo: number | null;
  safe: boolean;
  playerMovesFirst: boolean;
  bestMove?: string;
}

export type AutoPlanHpDistribution = ReadonlyMap<number, number>;

export interface AutoPlanDecisionTraceEntry {
  decision: string;
  option: string;
  cost: number;
  lowestSimulatedHp?: number;
  status: 'considered' | 'selected' | 'rejected';
  reason: string;
  beamPruning?: AutoPlanBeamPruning;
  leadSelection?: AutoPlanLeadSelection;
}

export interface AutoPlanLeadSelection {
  safety: AutoPlanSafety;
  itemChanges: Record<string, string | null>;
  candidateId: string;
  selectedId: string;
  leadLocked: boolean;
  candidateCost: readonly number[];
  selectedCost: readonly number[];
  reservePenalty: number;
}

export interface AutoPlanBeamState {
  leadId: string;
  attackerId: string;
  defenderId: string;
  won: boolean;
  finished: boolean;
  cost: {
    partyFaints: number;
    faintProbability: number;
    uncoveredOpponents: number;
    primaryQualityLoss: number;
    missingBackups: number;
    backupQualityLoss: number;
    resourcesSpent: number;
    turns: number;
  };
  remainingTurnsHeuristic: number;
  estimatedPartyIds: string[];
  counterCoverage: {
    defenderId: string;
    primary?: { attackerId: string; quality: number };
    backup?: { attackerId: string; quality: number };
  }[];
}

export interface AutoPlanBeamPruning {
  cause: 'duplicate' | 'previously-seen' | 'dominated' | 'beam-capacity';
  safety: AutoPlanSafety;
  width: number;
  step: number;
  itemChanges: Record<string, string | null>;
  candidate: AutoPlanBeamState;
  comparison?: AutoPlanBeamState;
  capacity?: {
    candidateRank: number;
    retained: {
      rank: number;
      leadId: string;
      attackerId: string;
      defenderId: string;
    }[];
  };
}
