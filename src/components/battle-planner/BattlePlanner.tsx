import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import Modal from 'react-bootstrap/Modal';
import type {
  BattleCombatant,
  BattleField,
  BattlePlanAction,
  BattlePlanActor,
  BattlePlanMove,
  BattlePlanRosterEntry,
  BattlePlanResidual,
  BattlePlanStateAction,
  BattlePlanPartyState,
  BattlePlanStepResult,
} from 'domain/index';
import { healBattlePlanParty, simulateBattlePlan } from 'engine/battlePlan';
import {
  buildBattleCalcBreakdowns,
  type BattleCalcBreakdown,
} from 'engine/battleCalc';
import { calculateBattleSpeed } from 'calc-runtime';
import {
  chooseAiSwitchIn,
  predictAiGraph,
  type RunAndBunPredictionInput,
} from 'engine/runAndBunAi';
import AiDecisionGraph from './AiDecisionGraph';
import { getMovePriority } from 'engine/movePriority';
import type { RankedSwitchIn } from 'ai/runAndBunAi';
import { useActiveAiProfile } from '../../nuzlocke/useActiveAiProfile';
import { useActiveInventory } from '../../nuzlocke/useActiveInventory';
import {
  type AutoPlanResult,
  type AutoPlanProgress,
  type AutoPlanConditionalPlan,
  type AutoPlanDecisionTraceEntry,
  type AutoPlanSafety,
  type FullAutoPlanInput,
} from 'engine/autoPlan';
import { DEFAULT_FULL_PLAN_SEARCH_NODES } from 'engine/autoPlan/autoPlanSettings';
import type {
  AutoPlanResult as GreedyAutoPlanResult,
  FullAutoPlanInput as GreedyFullAutoPlanInput,
} from 'engine/autoPlanGreedy';
import type {
  AutoPlanProvisionalPlan,
  AutoPlanWorkerMessage,
} from './autoPlanWorkerMessages';
import type { AutoPlanGreedyWorkerMessage } from './autoPlanGreedyWorkerMessages';
import { formatPlanDiagnostic, type AutoPlanAttempt } from './planDiagnostic';
import { runtimeConfig } from '../../config/runtimeConfig';
import { buildFullAutoPlanHttp } from 'adapters/autoPlanHttp';
import {
  importPlanDiagnostic,
  type DiagnosticLine,
  type ImportedPlanDiagnostic,
} from './importPlanDiagnostic';
import type {
  BattleStatId,
  BattleStatusName,
  BattleTerrain,
  BattleWeather,
} from 'domain/shared';
import type { MoveOption } from '../combatant/moves/moveOptions';
import { createMoveDraft, type MoveDraft } from '../combatant/moves/moveDraft';
import { buildMoveCatalog } from '../combatant/moves/moveCatalog';
import SearchableTypePicker from '../combatant/shared/SearchableTypePicker';
import HpRangeBar, {
  type HpRangeBarGain,
  type HpRangeBarLoss,
} from '../shared/HpRangeBar';
import PokemonSprite from '../shared/PokemonSprite';
import HeldItemOverlay from '../shared/HeldItemOverlay';
import './BattlePlanner.scss';

export type PreviousFight = {
  name: string;
  results: readonly BattlePlanStepResult[];
};

function describeConditionalAction(action: BattlePlanAction): string {
  if (action.type === 'move') {
    return `${action.actor} uses ${action.move.name}${action.move.skipped ? ' (lost turn)' : ''}`;
  }
  if (action.type === 'switch') {
    return `${action.actor} switches to ${action.targetPokemonId}`;
  }
  if (action.type === 'end-turn') {
    return 'End turn';
  }
  return `${action.actor} updates battle state`;
}

function ConditionalPlanView({ plan }: { plan: AutoPlanConditionalPlan }) {
  return (
    <ol className="small mb-0 ps-3">
      <li>
        Turn {plan.turn}: use {plan.attackerMove}.
        <ul className="ps-3">
          {plan.responses.map((response, index) => (
            <li key={`${response.opponentMove}-${index}`}>
              If the opponent uses {response.opponentMove}:
              <ol className="ps-3">
                {response.actions.map((action) => (
                  <li key={action.id}>{describeConditionalAction(action)}</li>
                ))}
              </ol>
              {response.next && <ConditionalPlanView plan={response.next} />}
            </li>
          ))}
        </ul>
      </li>
    </ol>
  );
}

type BattlePlannerProps = {
  generation: BattleCombatant['generation'];
  attacker: BattleCombatant;
  defender: BattleCombatant;
  field: BattleField;
  availableMoves: MoveOption[];
  attackerMoves: readonly MoveDraft[];
  defenderMoves: readonly MoveDraft[];
  attackerRoster: readonly BattlePlanRosterEntry[];
  excludedAttackerPokemonIds?: readonly string[];
  defenderRoster: readonly BattlePlanRosterEntry[];
  futureDefenderRoster?: readonly BattlePlanRosterEntry[];
  attackerRosterId: string;
  defenderRosterId: string;
  actions: BattlePlanAction[];
  onActionsChange: Dispatch<SetStateAction<BattlePlanAction[]>>;
  onAttackerRosterSelectionChange?: (pokemonId: string) => void;
  onAutoPlanPartyChange?: (
    pokemonIds: readonly string[],
  ) => string | { warning: string } | undefined;
  onAddPartyMember?: (pokemonId: string) => string | undefined;
  initialPartyState?: BattlePlanPartyState;
  lockAttackerLead?: boolean;
  originalAttackerLeadId?: string;
  onStartingAttackerChange?: (pokemonId: string) => void;
  currentFightName?: string;
  nextFightName?: string;
  previousFights?: readonly PreviousFight[];
  onContinueFight?: (continuation: {
    healed: boolean;
    leadId: string;
    roster: readonly BattlePlanRosterEntry[];
    partyState: BattlePlanPartyState;
    results: readonly BattlePlanStepResult[];
  }) => void;
  onStartNewSequence?: () => void;
  onBack: () => void;
  importedInput?: FullAutoPlanInput;
  onImportDiagnostic?: (plan: ImportedPlanDiagnostic) => void;
  backLabel?: string;
};

function createPlannerMove(): MoveDraft {
  return createMoveDraft('', { hits: 3 });
}

function createAction(actor: BattlePlanActor): BattlePlanAction {
  return {
    id: `${actor}-${Date.now()}-${Math.random()}`,
    actor,
    type: 'move',
    move: createPlannerMove(),
  };
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

const STATUS_OPTIONS: { value: BattleStatusName; label: string }[] = [
  { value: 'slp', label: 'Asleep' },
  { value: 'psn', label: 'Poisoned' },
  { value: 'tox', label: 'Badly poisoned' },
  { value: 'brn', label: 'Burned' },
  { value: 'frz', label: 'Frozen' },
  { value: 'par', label: 'Paralyzed' },
];
const WEATHER_OPTIONS: BattleWeather[] = [
  'Sun',
  'Rain',
  'Sand',
  'Hail',
  'Snow',
  'Harsh Sunshine',
  'Heavy Rain',
  'Strong Winds',
];
const TERRAIN_OPTIONS: BattleTerrain[] = [
  'Electric',
  'Grassy',
  'Psychic',
  'Misty',
];
const BOOST_STATS: { id: Exclude<BattleStatId, 'hp'>; label: string }[] = [
  { id: 'atk', label: 'Atk' },
  { id: 'def', label: 'Def' },
  { id: 'spa', label: 'SpA' },
  { id: 'spd', label: 'SpD' },
  { id: 'spe', label: 'Spe' },
];

function formatHpRange(range: { min: number; max: number }): string {
  return range.min === range.max ? `${range.min}` : `${range.min}-${range.max}`;
}

type SwitchPokemonOption = {
  name: string;
  displayName: string;
  species: string;
  group: string;
  types: string[];
};

function filterSwitchPokemonOptions(
  options: SwitchPokemonOption[],
  searchTerm: string,
): SwitchPokemonOption[] {
  const normalizedSearch = searchTerm.trim().toLowerCase();
  if (!normalizedSearch) {
    return options;
  }

  return options.filter((option) =>
    [option.displayName, option.group].some((value) =>
      value.toLowerCase().includes(normalizedSearch),
    ),
  );
}

type MovePreview = {
  option: MoveOption;
  breakdown: BattleCalcBreakdown;
};

const LOSS_KIND: Record<string, string> = {
  burn: 'burn',
  poison: 'poison',
  toxic: 'poison',
  sandstorm: 'weather',
  hail: 'cold',
};

function toLosses(residual: BattlePlanResidual | undefined): HpRangeBarLoss[] {
  return (residual?.parts ?? [])
    .filter((part) => part.amount > 0)
    .map((part) => ({
      label: part.source,
      amount: part.amount,
      kind: LOSS_KIND[part.source] ?? 'item',
    }));
}

function PlannerHpRange({
  range,
  maxHp,
  label,
  losses = [],
  gains = [],
}: {
  range: { min: number; max: number };
  maxHp: number;
  label: string;
  losses?: readonly HpRangeBarLoss[];
  gains?: readonly HpRangeBarGain[];
}) {
  if (maxHp <= 0) {
    return null;
  }

  return (
    <div className="battle-plan-hp d-grid gap-1 mt-1">
      <div className="d-flex justify-content-between gap-2 small text-secondary">
        <span>{label} remaining</span>
        <strong className="text-body fw-semibold">
          {range.min === 0 && range.max > 0 && (
            <span className="badge text-bg-warning me-2">Can KO</span>
          )}
          {range.max === 0 && (
            <span className="badge text-bg-danger me-2">KO</span>
          )}
          {formatHpRange(range)} / {maxHp} HP
        </strong>
      </div>
      <HpRangeBar
        min={range.min}
        max={range.max}
        maxHp={maxHp}
        label={label}
        losses={losses}
        gains={gains}
        showScale
        showPercentMarks
        useHealthColors
      />
      {range.min < range.max && (
        <span className="small text-secondary">Striped: possible HP range</span>
      )}
      {gains.length > 0 && (
        <div className="d-flex flex-wrap gap-1">
          {gains.map((gain, index) => (
            <span
              key={`${gain.label}-${index}`}
              className="small d-inline-flex align-items-center gap-1"
            >
              <span
                className={`hp-range-bar hp-range-bar-gain-${gain.kind} d-inline-block`}
                style={{ width: '0.6rem' }}
              />
              {gain.label}{' '}
              {gain.amount === (gain.maxAmount ?? gain.amount)
                ? `+${gain.amount}`
                : `+${gain.amount}-${gain.maxAmount}`}
            </span>
          ))}
        </div>
      )}
      {losses.length > 0 && (
        <div className="d-flex flex-wrap gap-1">
          {losses.map((loss) => (
            <span
              key={loss.label}
              className="small d-inline-flex align-items-center gap-1"
            >
              <span
                className={`hp-range-bar hp-range-bar-loss-${loss.kind} d-inline-block`}
                style={{ width: '0.6rem' }}
              />
              {loss.label} -{loss.amount}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

export default function BattlePlanner(props: BattlePlannerProps) {
  const [imported, setImported] = useState<ImportedPlanDiagnostic>();
  const [importedActions, setImportedActions] = useState<BattlePlanAction[]>(
    [],
  );
  const [importVersion, setImportVersion] = useState(0);
  const importedMoves = useMemo(
    () =>
      imported
        ? buildMoveCatalog(
            imported.input.generation,
            imported.input.field.moveBasePowers,
          )
        : props.availableMoves,
    [imported, props.availableMoves],
  );
  const openImported = (plan: ImportedPlanDiagnostic) => {
    setImported(plan);
    setImportedActions(plan.actions);
    setImportVersion((version) => version + 1);
  };
  const input = imported?.input;
  const attacker = input?.attackerRoster.find(
    (entry) => entry.id === input.attackerRosterId,
  );
  const defender = input?.defenderRoster.find(
    (entry) => entry.id === input.defenderRosterId,
  );
  return (
    <>
      <div hidden={Boolean(imported)}>
        <BattlePlannerContent {...props} onImportDiagnostic={openImported} />
      </div>
      {imported && input && attacker && defender && (
        <BattlePlannerContent
          key={importVersion}
          {...props}
          generation={input.generation}
          attacker={imported.attacker}
          defender={imported.defender}
          field={input.field}
          availableMoves={importedMoves}
          attackerMoves={attacker.moves.map((move) =>
            createMoveDraft(move.name, {
              ...move,
              useZ: move.useZ ?? false,
              useMax: move.useMax ?? false,
            }),
          )}
          defenderMoves={defender.moves.map((move) =>
            createMoveDraft(move.name, {
              ...move,
              useZ: move.useZ ?? false,
              useMax: move.useMax ?? false,
            }),
          )}
          attackerRoster={input.attackerRoster}
          defenderRoster={input.defenderRoster}
          futureDefenderRoster={input.futureDefenderRoster}
          attackerRosterId={input.attackerRosterId}
          defenderRosterId={input.defenderRosterId}
          excludedAttackerPokemonIds={[]}
          actions={importedActions}
          onActionsChange={setImportedActions}
          initialPartyState={input.initialPartyState}
          lockAttackerLead={input.lockStartingAttacker}
          originalAttackerLeadId={input.attackerRosterId}
          currentFightName={imported.fightName}
          importedInput={input}
          onImportDiagnostic={openImported}
          onBack={() => setImported(undefined)}
          backLabel="Return to current battle"
          onAttackerRosterSelectionChange={undefined}
          onStartingAttackerChange={undefined}
          onAutoPlanPartyChange={undefined}
          onAddPartyMember={undefined}
          onContinueFight={undefined}
          onStartNewSequence={undefined}
          nextFightName={undefined}
          previousFights={[]}
        />
      )}
    </>
  );
}

function BattlePlannerContent({
  generation,
  attacker,
  defender,
  field,
  availableMoves,
  attackerMoves,
  defenderMoves,
  attackerRoster,
  excludedAttackerPokemonIds = [],
  defenderRoster,
  futureDefenderRoster,
  attackerRosterId,
  defenderRosterId,
  actions,
  onActionsChange,
  onAttackerRosterSelectionChange,
  onAutoPlanPartyChange,
  onAddPartyMember,
  initialPartyState,
  lockAttackerLead = false,
  originalAttackerLeadId,
  onStartingAttackerChange,
  currentFightName,
  nextFightName,
  previousFights = [],
  onContinueFight,
  onStartNewSequence,
  onBack,
  importedInput,
  onImportDiagnostic,
  backLabel = 'Back to calculator',
}: BattlePlannerProps) {
  const activeAiProfile = useActiveAiProfile();
  const activeInventory = useActiveInventory();
  const aiProfile = importedInput
    ? importedInput.useRunAndBunAi
      ? 'run-and-bun'
      : undefined
    : activeAiProfile;
  const inventory = importedInput
    ? importedInput.availableItems
    : activeInventory;
  const [autoPlanSummary, setAutoPlanSummary] = useState<{
    headline?: string;
    notes?: readonly string[];
    decisionTrace?: readonly AutoPlanDecisionTraceEntry[];
    conditionalPlan?: AutoPlanConditionalPlan;
  }>();
  const [showAutoPlanTrace, setShowAutoPlanTrace] = useState(false);
  const [lastAutoPlanAttempt, setLastAutoPlanAttempt] =
    useState<AutoPlanAttempt>();
  const [includeDiagnosticDetails, setIncludeDiagnosticDetails] =
    useState(false);
  const [diagnosticText, setDiagnosticText] = useState('');
  const [copyDiagnosticStatus, setCopyDiagnosticStatus] = useState('');
  const [diagnosticExpectedOutcome, setDiagnosticExpectedOutcome] = useState<
    'unspecified' | 'win' | 'specific-line'
  >('unspecified');
  const [diagnosticReferenceNotes, setDiagnosticReferenceNotes] = useState('');
  const [importText, setImportText] = useState('');
  const [importFile, setImportFile] = useState<File>();
  const [importLoading, setImportLoading] = useState(false);
  const importFileInput = useRef<HTMLInputElement>(null);
  const [importLine, setImportLine] = useState<DiagnosticLine>('current');
  const [importError, setImportError] = useState('');
  const importId = useId();
  const [autoPlanSafety, setAutoPlanSafety] = useState<AutoPlanSafety>(
    importedInput?.safety ?? 'no-death',
  );
  const [opponentMoveMode, setOpponentMoveMode] = useState<
    'default' | 'most-likely' | 'threshold'
  >(importedInput?.opponentMoves?.mode ?? 'default');
  const [opponentThresholdInput, setOpponentThresholdInput] = useState(
    String(
      importedInput?.opponentMoves?.mode === 'threshold'
        ? importedInput.opponentMoves.minimumPercent
        : 10,
    ),
  );
  const opponentThreshold = Number(opponentThresholdInput);
  const customOpponentMoves =
    autoPlanSafety === 'no-death' && aiProfile === 'run-and-bun';
  const validOpponentThreshold =
    !customOpponentMoves ||
    opponentMoveMode !== 'threshold' ||
    (opponentThresholdInput.trim() !== '' &&
      Number.isFinite(opponentThreshold) &&
      opponentThreshold >= 0 &&
      opponentThreshold <= 100);
  const [autoPlanWidth, setAutoPlanWidth] = useState(
    importedInput?.beamWidth ?? 3,
  );
  const [counterCandidateLimit, setCounterCandidateLimit] = useState(
    importedInput?.counterCandidateLimit ?? 3,
  );
  const [searchCounterSwitches, setSearchCounterSwitches] = useState(
    importedInput?.searchCounterSwitches ?? false,
  );
  const [searchBudgetInput, setSearchBudgetInput] = useState(
    String(importedInput?.searchNodeBudget ?? DEFAULT_FULL_PLAN_SEARCH_NODES),
  );
  const searchNodeBudget = Number(searchBudgetInput);
  const validSearchBudget =
    Number.isSafeInteger(searchNodeBudget) && searchNodeBudget > 0;
  const [showAutoPlanSettings, setShowAutoPlanSettings] = useState(false);
  const [autoPlanProgress, setAutoPlanProgress] = useState<
    AutoPlanProgress & { finished: boolean }
  >();
  const [provisionalPlan, setProvisionalPlan] = useState<{
    planKey: string;
    plan: AutoPlanProvisionalPlan;
  }>();
  const [greedyComparison, setGreedyComparison] = useState<{
    planKey: string;
    plan: GreedyAutoPlanResult;
  }>();
  const [greedyComparisonStatus, setGreedyComparisonStatus] = useState<
    | { planKey: string; state: 'running' }
    | { planKey: string; state: 'failed'; message: string }
  >();
  const autoPlanRunning =
    autoPlanProgress !== undefined && !autoPlanProgress.finished;
  const progressPercent = autoPlanProgress?.finished
    ? 100
    : autoPlanProgress && autoPlanProgress.total > 0
      ? Math.min(
          99,
          Math.floor(
            ((autoPlanProgress.completed + autoPlanProgress.skipped) /
              autoPlanProgress.total) *
              100,
          ),
        )
      : undefined;
  const autoPlanWorker = useRef<Worker | null>(null);
  const greedyAutoPlanWorker = useRef<Worker | null>(null);
  const latestPlanKey = useRef('');
  useEffect(
    () => () => {
      autoPlanWorker.current?.terminate();
      greedyAutoPlanWorker.current?.terminate();
    },
    [],
  );
  const [continuationError, setContinuationError] = useState<string>();
  const [partyAdditionId, setPartyAdditionId] = useState('');
  const [partyAdditionError, setPartyAdditionError] = useState<string>();
  const [continuationSetup, setContinuationSetup] = useState<
    'fixed' | 'adjust'
  >('adjust');
  const [attackerItemOverrides, setAttackerItemOverrides] = useState<
    Record<string, string>
  >({});
  const attackerRosterWithItems = useMemo(
    () =>
      attackerRoster.map((entry) => {
        const item = attackerItemOverrides[entry.id];
        return item === undefined
          ? entry
          : {
              ...entry,
              combatant: { ...entry.combatant, item: item || undefined },
            };
      }),
    [attackerItemOverrides, attackerRoster],
  );
  // Remember which party selection each picker choice was made against, so a later party click
  // replaces the starting Pokémon unless the plan already contains switches.
  const [startingPokemonIds, setStartingPokemonIds] = useState({
    attacker: { id: attackerRosterId, basis: attackerRosterId },
    defender: { id: defenderRosterId, basis: defenderRosterId },
  });
  const resolveStartingId = (
    side: BattlePlanActor,
    roster: readonly BattlePlanRosterEntry[],
    rosterId: string,
  ) => {
    const stored = startingPokemonIds[side as 'attacker' | 'defender'];
    const switched = actions.some(
      (item) => item.type === 'switch' && item.actor === side,
    );
    const valid = roster.some((entry) => entry.id === stored.id);
    return valid && (switched || stored.basis === rosterId)
      ? stored.id
      : rosterId;
  };
  const activeStartingIds = {
    attacker: resolveStartingId(
      'attacker',
      attackerRosterWithItems,
      attackerRosterId,
    ),
    defender: resolveStartingId('defender', defenderRoster, defenderRosterId),
  };
  const effectiveAttacker = useMemo(() => {
    const item = attackerItemOverrides[activeStartingIds.attacker];
    return item === undefined
      ? attacker
      : { ...attacker, item: item || undefined };
  }, [activeStartingIds.attacker, attacker, attackerItemOverrides]);
  const simulation = useMemo(
    () =>
      simulateBattlePlan({
        generation,
        attacker: effectiveAttacker,
        defender,
        field,
        actions,
        attackerRoster: attackerRosterWithItems,
        defenderRoster,
        attackerRosterId: activeStartingIds.attacker,
        defenderRosterId: activeStartingIds.defender,
        initialPartyState,
      }),
    [
      actions,
      effectiveAttacker,
      defender,
      field,
      generation,
      attackerRosterWithItems,
      defenderRoster,
      activeStartingIds.attacker,
      activeStartingIds.defender,
      initialPartyState,
    ],
  );
  const results = simulation.results;
  const startingState = initialPartyState?.[activeStartingIds.attacker];
  const startingLeadFainted =
    startingState?.maxHp !== undefined && startingState.hp.max === 0;
  const originalLeadState =
    initialPartyState?.[originalAttackerLeadId ?? attackerRosterId];
  const originalLeadFainted =
    originalLeadState?.maxHp !== undefined && originalLeadState.hp.max === 0;
  const fixedLead = lockAttackerLead && !originalLeadFainted;
  const autoPlanInput: FullAutoPlanInput = {
    generation,
    field,
    attackerRoster: attackerRosterWithItems.filter(
      (entry) => !excludedAttackerPokemonIds.includes(entry.id),
    ),
    defenderRoster,
    futureDefenderRoster,
    attackerRosterId: activeStartingIds.attacker,
    defenderRosterId: activeStartingIds.defender,
    useRunAndBunAi: aiProfile === 'run-and-bun',
    initialPartyState,
    lockStartingAttacker: fixedLead,
    safety: autoPlanSafety,
    opponentMoves:
      customOpponentMoves && opponentMoveMode !== 'default'
        ? opponentMoveMode === 'most-likely'
          ? { mode: 'most-likely' }
          : { mode: 'threshold', minimumPercent: opponentThreshold }
        : undefined,
    availableItems: inventory,
    beamWidth: autoPlanWidth,
    counterCandidateLimit,
    searchCounterSwitches,
    searchNodeBudget,
  };
  const planKey = JSON.stringify([autoPlanInput, actions]);
  const greedyComparisonRunning =
    greedyComparisonStatus?.planKey === planKey &&
    greedyComparisonStatus.state === 'running';
  useEffect(() => {
    setDiagnosticText('');
    setCopyDiagnosticStatus('');
  }, [
    planKey,
    currentFightName,
    includeDiagnosticDetails,
    diagnosticExpectedOutcome,
    diagnosticReferenceNotes,
  ]);
  useEffect(() => {
    latestPlanKey.current = planKey;
  }, [planKey]);

  // Field and status in effect before the given step, including any "Set state" corrections.
  const fieldBefore = (index: number): BattleField =>
    results[index - 1]?.field ?? field;
  const withStatus = (
    entry: BattlePlanRosterEntry | undefined,
    fallback: BattleCombatant,
    index: number,
  ): BattleCombatant => {
    const combatant = entry?.combatant ?? fallback;
    const statuses = results[index - 1]?.statuses;
    const boosts = results[index - 1]?.boosts;
    const carried =
      entry &&
      attackerRosterWithItems.some((candidate) => candidate.id === entry.id)
        ? initialPartyState?.[entry.id]
        : undefined;
    const next =
      entry && statuses && entry.id in statuses
        ? { ...combatant, status: statuses[entry.id] }
        : carried
          ? {
              ...combatant,
              status: carried.status,
              currentHp:
                carried.maxHp === undefined
                  ? combatant.currentHp
                  : carried.hp.max,
              boosts: { hp: 0, atk: 0, def: 0, spa: 0, spd: 0, spe: 0 },
              abilityOn:
                combatant.ability === 'Unburden' ? false : combatant.abilityOn,
            }
          : combatant;
    const itemAtStep =
      entry && results[index - 1]
        ? results[index - 1].heldItems[entry.id]
        : next.item;
    const held =
      entry &&
      (results[index - 1]?.items[entry.id] ?? carried?.itemState) === 'consumed'
        ? { ...next, item: undefined }
        : { ...next, item: itemAtStep };
    const unburden =
      entry && held.ability === 'Unburden' && results[index - 1]
        ? {
            ...held,
            abilityOn: results[index - 1].unburdenActive[entry.id] ?? false,
          }
        : held;
    return entry && boosts?.[entry.id]
      ? { ...unburden, boosts: boosts[entry.id] }
      : unburden;
  };

  const updateAction = (
    id: string,
    updates: DistributiveOmit<BattlePlanAction, 'id'>,
  ) => {
    onActionsChange((current) => {
      const next = current.map((action) =>
        action.id === id ? { ...updates, id: action.id } : action,
      );
      // A switch resolves before the other side's move, so that move must target the incoming Pokémon.
      return updates.type === 'switch' ? orderTurnByPriority(next, id) : next;
    });
  };

  // HP/stat corrections made from a turn's bar live in one hidden "Set state" step per side,
  // placed after the turn's actions and before its end-of-turn tick.
  const setTurnState = (
    turn: { stepIndices: number[]; summaryIndex?: number },
    side: BattlePlanActor,
    updates: Partial<
      Pick<
        BattlePlanStateAction,
        'hp' | 'boosts' | 'status' | 'weather' | 'terrain'
      >
    >,
  ) => {
    onActionsChange((current) => {
      const existing = turn.stepIndices
        .map((index) => actions[index])
        .find(
          (item): item is BattlePlanStateAction =>
            item.type === 'state' &&
            item.source === 'turn' &&
            item.actor === side,
        );
      const base: BattlePlanStateAction = existing ?? {
        id: `state-${Date.now()}-${Math.random()}`,
        actor: side,
        type: 'state',
        source: 'turn',
      };
      const next = { ...base, ...updates };
      const empty =
        next.hp === undefined &&
        !next.boosts &&
        !next.status &&
        !next.weather &&
        !next.terrain;
      if (existing) {
        return empty
          ? current.filter((item) => item.id !== existing.id)
          : current.map((item) => (item.id === existing.id ? next : item));
      }
      if (empty) return current;
      const anchorId =
        turn.summaryIndex !== undefined
          ? actions[turn.summaryIndex].id
          : actions[turn.stepIndices.at(-1)!].id;
      const anchor = current.findIndex((item) => item.id === anchorId);
      const insertAt = turn.summaryIndex !== undefined ? anchor : anchor + 1;
      return [...current.slice(0, insertAt), next, ...current.slice(insertAt)];
    });
  };

  // Within a turn, the higher-priority move (or any switch) goes first; equal priority falls back to speed.
  const orderTurnByPriority = (
    list: BattlePlanAction[],
    changedId: string,
  ): BattlePlanAction[] => {
    const changedAt = list.findIndex((item) => item.id === changedId);
    if (changedAt < 0) return list;
    let start = changedAt;
    while (start > 0 && list[start - 1].type !== 'end-turn') start--;
    let end = changedAt;
    while (end + 1 < list.length && list[end + 1].type !== 'end-turn') end++;
    const slots = [];
    for (let i = start; i <= end; i++) {
      if (list[i].type === 'move' || list[i].type === 'switch') slots.push(i);
    }
    if (slots.length !== 2) return list;

    const [a, b] = slots;
    const first = list[a];
    const second = list[b];
    if (first.actor === second.actor) return list;

    const priorityOf = (action: BattlePlanAction) =>
      action.type === 'switch'
        ? 100
        : action.type === 'move' && action.move.name && !action.move.skipped
          ? getMovePriority(generation, action.move.name)
          : 0;
    const speedOf = (side: BattlePlanActor) => {
      try {
        return calculateBattleSpeed({
          generation,
          combatant: withStatus(
            getActiveRosterEntry(side, start),
            side === 'attacker' ? effectiveAttacker : defender,
            start,
          ),
          field: fieldBefore(start),
          side,
        });
      } catch {
        return 0;
      }
    };

    const diff =
      priorityOf(second) - priorityOf(first) ||
      speedOf(second.actor) - speedOf(first.actor);
    if (diff <= 0) return list;
    const next = [...list];
    next[a] = second;
    next[b] = first;
    return next;
  };

  const updateMove = (id: string, updates: Partial<BattlePlanMove>) => {
    onActionsChange((current) => {
      const next = current.map((action) =>
        action.id === id && action.type === 'move'
          ? {
              ...action,
              move: {
                ...action.move,
                ...updates,
                ...(updates.name !== undefined ? { aiSuggested: false } : {}),
              },
            }
          : action,
      );
      return updates.name !== undefined || updates.skipped !== undefined
        ? orderTurnByPriority(next, id)
        : next;
    });
  };

  const plannerStatusOf = (
    actor: BattlePlanActor,
    index: number,
  ): BattleStatusName | undefined => {
    const entry = getActiveRosterEntry(actor, index);
    const statuses = results[index - 1]?.statuses;
    if (entry && statuses && entry.id in statuses) return statuses[entry.id];
    const carried =
      actor === 'attacker' && entry ? initialPartyState?.[entry.id] : undefined;
    return carried ? carried.status : entry?.combatant.status;
  };

  const statusLabel = (status: BattleStatusName | undefined): string =>
    STATUS_OPTIONS.find((option) => option.value === status)?.label ?? '';

  const reorderTurn = (turnIndex: number, direction: -1 | 1) =>
    onActionsChange((current) => {
      const target = turnIndex + direction;
      if (target < 0 || target >= turns.length) return current;
      const byId = new Map(current.map((item) => [item.id, item]));
      // End-of-turn markers stay in their slots so an open (unclosed) turn is never merged into its neighbour.
      const slots = turns.map((turn) => ({
        body: turn.stepIndices
          .filter((index) => actions[index].type !== 'end-turn')
          .map((index) => actions[index].id),
        end:
          turn.summaryIndex !== undefined
            ? actions[turn.summaryIndex].id
            : undefined,
      }));
      [slots[turnIndex].body, slots[target].body] = [
        slots[target].body,
        slots[turnIndex].body,
      ];
      return slots
        .flatMap((slot) => [...slot.body, ...(slot.end ? [slot.end] : [])])
        .map((id) => byId.get(id))
        .filter((item): item is BattlePlanAction => Boolean(item));
    });

  // Turns are derived: each "End of turn" step closes the turn it belongs to.
  const turnNumbers = actions.reduce<number[]>((numbers, _action, index) => {
    const previous =
      index === 0
        ? 1
        : numbers[index - 1] + (actions[index - 1].type === 'end-turn' ? 1 : 0);
    numbers.push(previous);
    return numbers;
  }, []);
  const turns = actions.reduce<
    { number: number; stepIndices: number[]; summaryIndex?: number }[]
  >((groups, action, index) => {
    const open = groups.at(-1);
    if (!open || open.summaryIndex !== undefined) {
      groups.push({
        number: turnNumbers[index],
        stepIndices: [],
        summaryIndex: undefined,
      });
    }
    const current = groups.at(-1)!;
    if (action.type === 'end-turn') current.summaryIndex = index;
    else current.stepIndices.push(index);
    return groups;
  }, []);

  const resetPlan = () => {
    onActionsChange([]);
    setAttackerItemOverrides({});
  };

  const confirmReplace = () =>
    actions.length === 0 ||
    window.confirm('Replace the current plan with an auto plan?');

  const applyItemChanges = (
    changes: Readonly<Record<string, string | undefined>>,
  ) => {
    if (Object.keys(changes).length === 0) return;
    setAttackerItemOverrides((current) => ({
      ...current,
      ...Object.fromEntries(
        Object.entries(changes).map(([id, item]) => [id, item ?? '']),
      ),
    }));
  };

  // Plans the whole battle: best lead, held items, switches and the AI's predicted replacements.
  const runFullAutoPlan = (continueFromHere = false) => {
    if (!validSearchBudget || !validOpponentThreshold) return;
    if (!continueFromHere && !confirmReplace()) return;
    setShowAutoPlanSettings(false);
    if (
      !autoPlanInput.attackerRoster.some(
        (entry) => entry.id === activeStartingIds.attacker,
      )
    ) {
      setAutoPlanSummary({
        headline:
          'Choose a Pokémon outside the Death box before auto planning.',
        notes: [],
      });
      return;
    }
    if (continueFromHere) {
      const lastEndTurn = actions
        .map((action) => action.type)
        .lastIndexOf('end-turn');
      if (
        actions
          .slice(lastEndTurn + 1)
          .some((action) => action.type === 'move' || action.type === 'switch')
      ) {
        setAutoPlanSummary({
          headline: 'Complete the current turn first.',
          notes: ['Close the turn before planning the rest of the fight.'],
        });
        return;
      }
    }
    const planningInput = continueFromHere
      ? {
          ...autoPlanInput,
          continuationActions: actions,
          allowContinuationSetupChanges: continuationSetup === 'adjust',
        }
      : autoPlanInput;
    const attempt: AutoPlanAttempt = {
      fightName: currentFightName,
      input: planningInput,
      status: 'running',
    };
    setDiagnosticText('');
    setCopyDiagnosticStatus('');
    setLastAutoPlanAttempt(attempt);
    setAutoPlanSummary(undefined);
    setProvisionalPlan(undefined);
    setAutoPlanProgress({
      message: 'Starting planner...',
      completed: 0,
      skipped: 0,
      total: 0,
      finished: false,
    });
    if (runtimeConfig.presetApiUrl) {
      setAutoPlanProgress({
        message: 'Running search on the server...',
        completed: 0,
        skipped: 0,
        total: 0,
        finished: false,
      });
      void buildFullAutoPlanHttp(runtimeConfig.presetApiUrl, planningInput)
        .then((plan) => {
          setLastAutoPlanAttempt({
            ...attempt,
            status: 'completed',
            result: plan,
          });
          setAutoPlanProgress((current) =>
            current && {
              ...current,
              message: 'Search complete',
              finished: true,
            },
          );
          if (latestPlanKey.current !== planKey) {
            setAutoPlanSummary({
              headline: 'Plan not applied.',
              notes: [
                'The battle or plan changed while searching. Run auto plan again.',
              ],
            });
          } else {
            applyAutoPlan(plan, continueFromHere);
          }
        })
        .catch((error: unknown) => {
          const message =
            error instanceof Error ? error.message : String(error);
          setLastAutoPlanAttempt({
            ...attempt,
            status: 'failed',
            error: message,
          });
          setAutoPlanProgress(undefined);
          setAutoPlanSummary({
            headline: 'Auto planning failed.',
            notes: [message],
          });
        });
      return;
    }
    let worker: Worker;
    try {
      worker = new Worker(new URL('./autoPlanWorker.ts', import.meta.url), {
        type: 'module',
      });
      autoPlanWorker.current = worker;
      worker.onmessage = (event: MessageEvent<AutoPlanWorkerMessage>) => {
        if (autoPlanWorker.current !== worker) return;
        if (event.data.type === 'progress') {
          setAutoPlanProgress({ ...event.data.progress, finished: false });
          return;
        }
        if (event.data.type === 'candidate') {
          if (latestPlanKey.current === planKey) {
            setProvisionalPlan({ planKey, plan: event.data.plan });
          }
          return;
        }
        worker.terminate();
        autoPlanWorker.current = null;
        setProvisionalPlan(undefined);
        setDiagnosticText('');
        setCopyDiagnosticStatus('');
        if (event.data.type === 'error') {
          setLastAutoPlanAttempt({
            ...attempt,
            status: 'failed',
            error: event.data.message,
          });
          setAutoPlanProgress(undefined);
          setAutoPlanSummary({
            headline: 'Auto planning failed.',
            notes: [event.data.message],
          });
        } else {
          setLastAutoPlanAttempt({
            ...attempt,
            status: 'completed',
            result: event.data.plan,
          });
          setAutoPlanProgress(
            (current) =>
              current && {
                ...current,
                message: 'Search complete',
                finished: true,
              },
          );
          if (latestPlanKey.current !== planKey) {
            setAutoPlanSummary({
              headline: 'Plan not applied.',
              notes: [
                'The battle or plan changed while searching. Run auto plan again.',
              ],
            });
          } else {
            applyAutoPlan(event.data.plan, continueFromHere);
          }
        }
      };
      worker.onerror = (event) => {
        if (autoPlanWorker.current !== worker) return;
        worker.terminate();
        autoPlanWorker.current = null;
        setProvisionalPlan(undefined);
        setDiagnosticText('');
        setAutoPlanProgress(undefined);
        setLastAutoPlanAttempt({
          ...attempt,
          status: 'failed',
          error: event.message || 'The planner worker could not start.',
        });
        setAutoPlanSummary({
          headline: 'Auto planning failed.',
          notes: [event.message || 'The planner worker could not start.'],
        });
      };
      worker.onmessageerror = () => {
        if (autoPlanWorker.current !== worker) return;
        worker.terminate();
        autoPlanWorker.current = null;
        setProvisionalPlan(undefined);
        setDiagnosticText('');
        setAutoPlanProgress(undefined);
        setLastAutoPlanAttempt({
          ...attempt,
          status: 'failed',
          error: 'The planner returned an unreadable response.',
        });
        setAutoPlanSummary({
          headline: 'Auto planning failed.',
          notes: ['The planner returned an unreadable response.'],
        });
      };
      worker.postMessage(planningInput);
    } catch (error) {
      autoPlanWorker.current?.terminate();
      autoPlanWorker.current = null;
      setProvisionalPlan(undefined);
      setDiagnosticText('');
      setAutoPlanProgress(undefined);
      setLastAutoPlanAttempt({
        ...attempt,
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
      });
      setAutoPlanSummary({
        headline: 'Auto planning failed.',
        notes: [error instanceof Error ? error.message : String(error)],
      });
    }
  };

  const runGreedyComparison = () => {
    greedyAutoPlanWorker.current?.terminate();
    greedyAutoPlanWorker.current = null;
    setGreedyComparison(undefined);
    setGreedyComparisonStatus({ planKey, state: 'running' });
    if (
      !autoPlanInput.attackerRoster.some(
        (entry) => entry.id === autoPlanInput.attackerRosterId,
      )
    ) {
      setGreedyComparisonStatus({
        planKey,
        state: 'failed',
        message: 'Choose a Pokémon outside the Death box before comparing.',
      });
      return;
    }

    const greedyInput: GreedyFullAutoPlanInput = {
      generation: autoPlanInput.generation,
      field: autoPlanInput.field,
      attackerRoster: autoPlanInput.attackerRoster,
      defenderRoster: autoPlanInput.defenderRoster,
      attackerRosterId: autoPlanInput.attackerRosterId,
      defenderRosterId: autoPlanInput.defenderRosterId,
      useRunAndBunAi: autoPlanInput.useRunAndBunAi,
      safety: autoPlanInput.safety,
      availableItems: autoPlanInput.availableItems,
    };

    try {
      const worker = new Worker(
        new URL('./autoPlanGreedyWorker.ts', import.meta.url),
        { type: 'module' },
      );
      greedyAutoPlanWorker.current = worker;
      const fail = (message: string) => {
        if (greedyAutoPlanWorker.current !== worker) return;
        worker.terminate();
        greedyAutoPlanWorker.current = null;
        setGreedyComparisonStatus({
          planKey,
          state: 'failed',
          message,
        });
      };
      worker.onmessage = (event: MessageEvent<AutoPlanGreedyWorkerMessage>) => {
        if (greedyAutoPlanWorker.current !== worker) return;
        worker.terminate();
        greedyAutoPlanWorker.current = null;
        if (latestPlanKey.current !== planKey) {
          setGreedyComparisonStatus({
            planKey,
            state: 'failed',
            message:
              'The battle or plan changed during comparison. Run it again.',
          });
          return;
        }
        if (event.data.type === 'error') {
          setGreedyComparisonStatus({
            planKey,
            state: 'failed',
            message: event.data.message,
          });
        } else {
          setGreedyComparison({ planKey, plan: event.data.plan });
          setGreedyComparisonStatus(undefined);
        }
      };
      worker.onerror = (event) =>
        fail(event.message || 'The original planner could not start.');
      worker.onmessageerror = () =>
        fail('The original planner returned an unreadable response.');
      worker.postMessage(greedyInput);
    } catch (error) {
      greedyAutoPlanWorker.current?.terminate();
      greedyAutoPlanWorker.current = null;
      setGreedyComparisonStatus({
        planKey,
        state: 'failed',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const applyAutoPlan = (
    plan: AutoPlanResult,
    continueFromHere = false,
    isGreedyPlan = false,
  ) => {
    if (
      !isGreedyPlan &&
      autoPlanSafety !== 'any' &&
      (plan.outcome === 'no-ko' || plan.safetyTierAchieved !== autoPlanSafety)
    ) {
      setAutoPlanSummary({
        headline: 'No plan found at the requested safety setting.',
        notes:
          plan.outcome === 'no-ko'
            ? plan.notes
            : [
                'A less safe plan was not applied. Try a wider search or choose a less strict safety setting.',
              ],
        decisionTrace: plan.decisionTrace,
      });
      return;
    }
    if (plan.actions.length === 0) {
      setAutoPlanSummary({
        headline: 'No plan found.',
        notes: plan.notes,
        decisionTrace: plan.decisionTrace,
      });
      return;
    }

    let partyWarning: string | undefined;
    if (!continueFromHere || continuationSetup === 'adjust') {
      const partyIds = [
        ...new Set([
          plan.startingAttackerId ?? activeStartingIds.attacker,
          ...plan.actions.flatMap((action) =>
            action.actor === 'attacker' && action.type === 'switch'
              ? [action.targetPokemonId]
              : action.actor === 'attacker' &&
                  action.type === 'move' &&
                  action.pokemonId
                ? [action.pokemonId]
                : [],
          ),
        ]),
      ];
      const carriedPartyIds =
        initialPartyState || continueFromHere
          ? attackerRosterWithItems
              .filter((entry) => entry.source === 'party')
              .map((entry) => entry.id)
          : [];
      const desiredPartyIds = [...new Set([...carriedPartyIds, ...partyIds])];
      const additions = desiredPartyIds.some(
        (id) =>
          id !== activeStartingIds.attacker &&
          attackerRosterWithItems.some(
            (entry) => entry.id === id && entry.source === 'box',
          ),
      );
      const partyUpdate =
        !continueFromHere || additions
          ? onAutoPlanPartyChange?.(desiredPartyIds)
          : undefined;
      if (typeof partyUpdate === 'string') {
        setAutoPlanSummary({
          headline: 'Party not updated.',
          notes: [partyUpdate],
          decisionTrace: plan.decisionTrace,
          conditionalPlan: plan.conditionalPlan,
        });
        return;
      }
      partyWarning = partyUpdate?.warning;

      if (!continueFromHere) applyItemChanges(plan.itemChanges);
      const lead = plan.startingAttackerId;
      if (!continueFromHere && lead && lead !== activeStartingIds.attacker) {
        setStartingPokemonIds((current) => ({
          ...current,
          attacker: { id: lead, basis: attackerRosterId },
        }));
        onAttackerRosterSelectionChange?.(lead);
        onStartingAttackerChange?.(lead);
      }
    }
    onActionsChange(plan.actions);
    setAutoPlanSummary({
      ...(plan.outcome === 'no-ko'
        ? {
            headline: 'No line found that defeats the whole opposing party.',
            notes: plan.notes,
          }
        : {}),
      ...(partyWarning
        ? {
            notes: [
              ...(plan.outcome === 'no-ko' ? plan.notes : []),
              partyWarning,
            ],
          }
        : {}),
      decisionTrace: plan.decisionTrace,
      conditionalPlan: plan.conditionalPlan,
    });
  };

  const getActorRoster = (actor: BattlePlanActor) =>
    actor === 'attacker' ? attackerRosterWithItems : defenderRoster;

  const getActiveRosterEntry = (actor: BattlePlanActor, index: number) => {
    const initialId = activeStartingIds[actor];
    const previous = [...results.slice(0, index)]
      .reverse()
      .find(
        (result) => result.action.actor === actor && result.activePokemonId,
      );
    const currentAction = actions[index];
    const selectedId =
      currentAction?.actor === actor && currentAction.type === 'move'
        ? currentAction.pokemonId
        : undefined;
    return (
      getActorRoster(actor).find(
        (entry) =>
          entry.id === (selectedId ?? previous?.activePokemonId ?? initialId),
      ) ?? getActorRoster(actor)[0]
    );
  };

  // The first step of a turn goes to the faster active Pokémon; the second goes to the other one.
  const getNextActor = (): BattlePlanActor => {
    const lastEndTurn = actions
      .map((item) => item.type)
      .lastIndexOf('end-turn');
    const turnActions = actions
      .slice(lastEndTurn + 1)
      .filter((item) => item.type === 'move' || item.type === 'switch');
    const last = turnActions.at(-1);
    if (last && turnActions.length % 2 === 1) {
      return last.actor === 'attacker' ? 'defender' : 'attacker';
    }

    const index = actions.length;
    const speedOf = (side: BattlePlanActor) =>
      calculateBattleSpeed({
        generation,
        combatant: withStatus(
          getActiveRosterEntry(side, index),
          side === 'attacker' ? effectiveAttacker : defender,
          index,
        ),
        field: fieldBefore(index),
        side,
      });
    try {
      return speedOf('defender') > speedOf('attacker')
        ? 'defender'
        : 'attacker';
    } catch {
      return last?.actor === 'attacker' ? 'defender' : 'attacker';
    }
  };

  const getActorMoveOptions = (
    actor: BattlePlanActor,
    index: number,
  ): MoveOption[] => {
    const moves =
      getActiveRosterEntry(actor, index)?.moves ??
      (actor === 'attacker' ? attackerMoves : defenderMoves);
    const selectedNames = new Set(
      moves.map((move) => move.name.trim().toLowerCase()).filter(Boolean),
    );

    return availableMoves.filter((move) =>
      selectedNames.has(move.name.toLowerCase()),
    );
  };

  const getMovePreviews = (
    action: Extract<BattlePlanAction, { type: 'move' }>,
    index: number,
  ): MovePreview[] => {
    const activeActor = withStatus(
      getActiveRosterEntry(action.actor, index),
      action.actor === 'attacker' ? effectiveAttacker : defender,
      index,
    );
    const targetActor = action.actor === 'attacker' ? 'defender' : 'attacker';
    const activeTarget = withStatus(
      getActiveRosterEntry(targetActor, index),
      action.actor === 'attacker' ? defender : effectiveAttacker,
      index,
    );
    const previousResult = results[index - 1];
    const actorHp =
      action.actor === 'attacker'
        ? previousResult?.attackerHp.max
        : previousResult?.defenderHp.max;
    const targetHp =
      action.actor === 'attacker'
        ? previousResult?.defenderHp.max
        : previousResult?.attackerHp.max;
    const moveOptions = getActorMoveOptions(action.actor, index);
    const breakdowns = buildBattleCalcBreakdowns({
      generation,
      attacker: { ...activeActor, currentHp: actorHp ?? activeActor.currentHp },
      defender: {
        ...activeTarget,
        currentHp: targetHp ?? activeTarget.currentHp,
      },
      field: fieldBefore(index),
      moves: moveOptions.map((option) => ({
        ...action.move,
        name: option.name,
      })),
    });

    return breakdowns.flatMap((breakdown) => {
      const option = moveOptions[breakdown.slotIndex];
      return option ? [{ option, breakdown }] : [];
    });
  };

  // New defender steps start on the AI's post-KO switch-in, or else its most likely move.
  const createPlannedAction = (
    actor: BattlePlanActor,
    index = actions.length,
  ): BattlePlanAction => {
    if (actor === 'defender') {
      const [next] = getAiSwitchOrder(index);
      if (next) {
        return {
          id: `defender-${Date.now()}-${Math.random()}`,
          actor,
          type: 'switch',
          targetPokemonId: next.id,
        };
      }
    }
    const active = getActiveRosterEntry(actor, index);
    const pending = active && results[index - 1]?.chargingMoves?.[active.id];
    if (pending) {
      return {
        id: `${actor}-${Date.now()}-${Math.random()}`,
        actor,
        type: 'move',
        move: pending,
      };
    }

    const action = createAction(actor);
    if (actor !== 'defender' || action.type !== 'move') {
      return action;
    }

    const [top] = getAiPredictions(index);
    return top
      ? {
          ...action,
          move: { ...action.move, name: top.name, aiSuggested: true },
        }
      : action;
  };

  // Defender Pokémon that a guaranteed KO has already knocked out before this step.
  const getFaintedIds = (index: number): Set<string> => {
    const fainted = new Set(
      Object.entries(initialPartyState ?? {})
        .filter(([, state]) => state.maxHp !== undefined && state.hp.max === 0)
        .map(([id]) => id),
    );
    for (let step = 0; step < index; step++) {
      const result = results[step];
      if (result?.action.type === 'state' && result.action.hp !== undefined) {
        const entry = getActiveRosterEntry(result.action.actor, step);
        if (entry && result.action.hp === 0) fainted.add(entry.id);
        else if (entry) fainted.delete(entry.id);
        continue;
      }
      if (!result?.isKo || result.error) continue;
      if (result.action.type === 'end-turn') {
        for (const side of ['attacker', 'defender'] as const) {
          const hp =
            side === 'attacker' ? result.attackerHp : result.defenderHp;
          const entry = getActiveRosterEntry(side, step);
          if (hp.max === 0 && entry) fainted.add(entry.id);
        }
        continue;
      }
      const victim =
        result.action.actor === 'attacker' ? 'defender' : 'attacker';
      const entry = getActiveRosterEntry(victim, step);
      if (entry) fainted.add(entry.id);
    }
    return fainted;
  };

  // Roster ids the AI would bring in, best first, when its active Pokémon has fainted.
  const getAiSwitchOrder = (index: number): RankedSwitchIn[] => {
    if (aiProfile !== 'run-and-bun') return [];
    const active = getActiveRosterEntry('defender', index);
    const fainted = getFaintedIds(index);
    if (!active || !fainted.has(active.id)) return [];

    const playerEntry = getActiveRosterEntry('attacker', index);
    const player = withStatus(playerEntry, effectiveAttacker, index);
    const candidates = defenderRoster.filter(
      (entry) => entry.id !== active.id && !fainted.has(entry.id),
    );
    if (candidates.length === 0) return [];

    return chooseAiSwitchIn({
      generation,
      player,
      playerHp: results[index - 1]?.attackerHp.max ?? player.currentHp,
      playerMoves: (playerEntry?.moves ?? attackerMoves).map(
        (move) => move.name,
      ),
      field: fieldBefore(index),
      candidates: candidates.map((entry) => ({
        id: entry.id,
        combatant: entry.combatant,
        moves: entry.moves.map((move) => move.name),
      })),
    });
  };

  // After a KO the replacement is its own row: nobody attacks while the fainted side sends in a new Pokémon.
  const createReplacementTurn = (): BattlePlanAction[] => {
    const index = actions.length;
    const fainted = getFaintedIds(index);
    const added: BattlePlanAction[] = [];
    for (const side of ['attacker', 'defender'] as const) {
      const active = getActiveRosterEntry(side, index);
      if (!active || !fainted.has(active.id)) continue;
      const aiPick =
        side === 'defender' ? getAiSwitchOrder(index)[0]?.id : undefined;
      const targetPokemonId =
        aiPick ??
        getSwitchOptions(side, index).find(
          (option) => !fainted.has(option.name),
        )?.name;
      if (!targetPokemonId) continue;
      added.push({
        id: `${side}-${Date.now()}-${Math.random()}`,
        actor: side,
        type: 'switch',
        targetPokemonId,
      });
    }
    if (added.length > 0) {
      added.push({
        id: `end-turn-${Date.now()}-${Math.random()}`,
        actor: 'attacker',
        type: 'end-turn',
        replacement: true,
      });
    }
    return added;
  };

  const getAiInput = (index: number): RunAndBunPredictionInput | undefined => {
    if (aiProfile !== 'run-and-bun') return undefined;
    // Both sides choose before any move or switch in this turn resolves.
    let decisionIndex = index;
    for (let step = index - 1; step >= 0; step--) {
      const action = actions[step];
      if (
        action.type === 'end-turn' ||
        (action.actor === 'defender' && action.type !== 'state')
      ) {
        break;
      }
      if (
        action.actor === 'attacker' &&
        (action.type === 'move' || action.type === 'switch')
      ) {
        decisionIndex = step;
      }
    }
    const aiEntry = getActiveRosterEntry('defender', decisionIndex);
    const playerEntry = getActiveRosterEntry('attacker', decisionIndex);
    const previous = results[decisionIndex - 1];
    const ai = withStatus(aiEntry, defender, decisionIndex);
    const player = withStatus(playerEntry, effectiveAttacker, decisionIndex);
    const lastDefenderAction = actions
      .slice(0, decisionIndex)
      .reverse()
      .find((item) => item.actor === 'defender');
    return {
      generation,
      ai,
      player,
      field: fieldBefore(decisionIndex),
      aiHp: previous?.defenderHp.max ?? ai.currentHp,
      playerHp: previous?.attackerHp.max ?? player.currentHp,
      aiMoves: (aiEntry?.moves ?? defenderMoves).map((move) => move.name),
      playerMoves: (playerEntry?.moves ?? attackerMoves).map(
        (move) => move.name,
      ),
      firstTurnOut: lastDefenderAction?.type !== 'move',
      aiBerryEaten: aiEntry
        ? (previous?.eatenBerries[aiEntry.id] ?? 'no')
        : 'no',
    };
  };

  const getAiPredictions = (index: number) => {
    const input = getAiInput(index);
    return input ? predictAiGraph(input).moves : [];
  };

  const getAiPredictionsRef = useRef(getAiPredictions);
  getAiPredictionsRef.current = getAiPredictions;
  const orderTurnByPriorityRef = useRef(orderTurnByPriority);
  orderTurnByPriorityRef.current = orderTurnByPriority;

  useEffect(() => {
    const suggestions = new Map<string, string>();
    actions.forEach((action, index) => {
      if (
        action.type !== 'move' ||
        action.actor !== 'defender' ||
        !action.move.aiSuggested
      ) {
        return;
      }
      const [top] = getAiPredictionsRef.current(index);
      if (top && top.name !== action.move.name) {
        suggestions.set(action.id, top.name);
      }
    });
    if (suggestions.size === 0) return;

    onActionsChange((current) => {
      const changed = new Set<string>();
      let next = current.map((action) => {
        const name = suggestions.get(action.id);
        if (
          action.type !== 'move' ||
          !action.move.aiSuggested ||
          !name ||
          name === action.move.name
        ) {
          return action;
        }
        changed.add(action.id);
        return { ...action, move: { ...action.move, name } };
      });
      for (const id of changed) next = orderTurnByPriorityRef.current(next, id);
      return next;
    });
  }, [
    actions,
    aiProfile,
    attackerMoves,
    defenderMoves,
    onActionsChange,
    results,
  ]);

  const getSwitchOptions = (
    actor: BattlePlanActor,
    index: number,
  ): SwitchPokemonOption[] => {
    const activeId = getActiveRosterEntry(actor, index)?.id;
    const fainted = getFaintedIds(index);
    return getRosterOptions(actor).filter(
      (entry) =>
        entry.name !== activeId &&
        (!initialPartyState || !fainted.has(entry.name)),
    );
  };

  const getRosterOptions = (actor: BattlePlanActor): SwitchPokemonOption[] =>
    getActorRoster(actor)
      .map((entry) => ({
        name: entry.id,
        displayName: entry.label,
        species: entry.combatant.species || entry.combatant.name,
        group:
          actor === 'attacker'
            ? entry.source === 'party'
              ? 'Party'
              : 'Box'
            : entry.source,
        types: [...entry.combatant.types],
      }))
      .sort((left, right) => {
        const groupOrder = { Party: 0, Box: 1 };
        return (
          (groupOrder[left.group as keyof typeof groupOrder] ?? 2) -
            (groupOrder[right.group as keyof typeof groupOrder] ?? 2) ||
          left.displayName.localeCompare(right.displayName)
        );
      });

  const continuationDisabled =
    actions.length > 0 &&
    (startingLeadFainted || results.some((result) => Boolean(result.error)));

  const partyMemberIds = new Set(
    attackerRosterWithItems
      .filter(
        (entry) =>
          entry.source === 'party' || entry.id === activeStartingIds.attacker,
      )
      .map((entry) => entry.id),
  );
  const addablePartyMembers = attackerRosterWithItems.filter(
    (entry) =>
      entry.source === 'box' &&
      !partyMemberIds.has(entry.id) &&
      !excludedAttackerPokemonIds.includes(entry.id),
  );

  const continueFight = (heal: boolean) => {
    if (!onContinueFight) return;
    try {
      const roster = attackerRosterWithItems.map((entry) => ({
        ...entry,
        combatant: {
          ...entry.combatant,
          item: simulation.partyState[entry.id]?.item,
        },
      }));
      const partyState = heal
        ? healBattlePlanParty(generation, field, roster, simulation.partyState)
        : simulation.partyState;
      setContinuationError(undefined);
      onContinueFight({
        healed: heal,
        leadId: activeStartingIds.attacker,
        roster,
        partyState,
        results,
      });
    } catch (error) {
      setContinuationError(
        error instanceof Error ? error.message : String(error),
      );
    }
  };

  return (
    <section
      className="battle-planner d-grid gap-3 p-3 border rounded-3 bg-body"
      aria-label="Battle planner"
    >
      <div className="battle-planner-header sticky-top bg-body py-2 border-bottom d-flex justify-content-between gap-3 align-items-start">
        <div>
          <p className="battle-planner-kicker small fw-bold text-uppercase text-success mb-0">
            Battle planner
          </p>
          {aiProfile === 'run-and-bun' && (
            <span className="badge text-bg-success mt-1">
              Opponent AI: Pokémon Run &amp; Bun (1.07)
            </span>
          )}
          {!aiProfile && (
            <p className="small text-body-secondary mb-0 mt-1">
              Opponent AI: none. Enable one on the active run in the Nuzlocke
              tracker to see move predictions here.
            </p>
          )}
          <div className="battle-planner-starting-pokemon d-flex flex-wrap gap-3 mt-2">
            {(['attacker', 'defender'] as const).map((side) => (
              <label
                key={side}
                className="d-grid gap-1 small fw-semibold text-secondary"
              >
                <span>
                  {side === 'attacker' ? 'Attacker' : 'Defender'} starting
                  Pokémon
                </span>
                {side === 'attacker' && fixedLead ? (
                  <span className="text-body">
                    {
                      attackerRosterWithItems.find(
                        (entry) => entry.id === activeStartingIds.attacker,
                      )?.label
                    }{' '}
                    (same lead)
                  </span>
                ) : (
                  <SearchableTypePicker
                    value={activeStartingIds[side]}
                    options={getRosterOptions(side)}
                    onSelect={(id) => {
                      setStartingPokemonIds((current) => ({
                        ...current,
                        [side]: {
                          id,
                          basis:
                            side === 'attacker'
                              ? attackerRosterId
                              : defenderRosterId,
                        },
                      }));
                      if (side === 'attacker') {
                        onAttackerRosterSelectionChange?.(id);
                        onStartingAttackerChange?.(id);
                      }
                    }}
                    ariaLabel={`${side === 'attacker' ? 'Attacker' : 'Defender'} starting Pokémon`}
                    placeholder="— Select Pokémon —"
                    filterOptions={filterSwitchPokemonOptions}
                    getTypes={(option) => option.types}
                    getDisplayName={(option) => option.displayName}
                    renderLeading={(option) => (
                      <PokemonSprite
                        className="battle-plan-switch-sprite"
                        name={option.species}
                        alt=""
                      />
                    )}
                    getGroup={(option) => option.group}
                    isOptionDisabled={(option) => {
                      if (side !== 'attacker') return false;
                      const state = initialPartyState?.[option.name];
                      return state?.maxHp !== undefined && state.hp.max === 0;
                    }}
                    emptyMessage="No Pokémon found"
                  />
                )}
              </label>
            ))}
          </div>
        </div>
        <div className="battle-planner-header-actions d-flex flex-wrap gap-2">
          <button
            type="button"
            className="btn btn-sm btn-outline-secondary text-nowrap"
            onClick={onBack}
          >
            {backLabel}
          </button>
          <button
            type="button"
            className="btn btn-sm btn-primary text-nowrap"
            onClick={() => setShowAutoPlanSettings(true)}
            disabled={autoPlanRunning || greedyComparisonRunning}
          >
            Auto plan
          </button>
          <button
            type="button"
            className="btn btn-sm btn-outline-primary text-nowrap"
            onClick={runGreedyComparison}
            disabled={autoPlanRunning || greedyComparisonRunning}
          >
            Compare #110 planner
          </button>
          <button
            type="button"
            className="btn btn-sm btn-success text-nowrap"
            disabled={startingLeadFainted}
            onClick={() => {
              // Adds the whole turn: the faster side first, then the other, then closes the turn.
              const lastEndTurn = actions
                .map((item) => item.type)
                .lastIndexOf('end-turn');
              const turnActions = actions
                .slice(lastEndTurn + 1)
                .filter(
                  (item) => item.type === 'move' || item.type === 'switch',
                );
              const first = getNextActor();
              const replacement =
                turnActions.length === 0 ? createReplacementTurn() : [];
              if (replacement.length > 0) {
                onActionsChange((current) => [...current, ...replacement]);
                return;
              }
              const added: BattlePlanAction[] = [];
              if (turnActions.length === 0) {
                added.push(
                  createPlannedAction(first),
                  createPlannedAction(
                    first === 'attacker' ? 'defender' : 'attacker',
                  ),
                );
              } else if (turnActions.length === 1) {
                added.push(createPlannedAction(first));
              } else {
                added.push(
                  createPlannedAction(first),
                  createPlannedAction(
                    first === 'attacker' ? 'defender' : 'attacker',
                  ),
                );
              }
              added.push({
                id: `end-turn-${Date.now()}-${Math.random()}`,
                actor: 'attacker',
                type: 'end-turn',
              });
              onActionsChange((current) => [...current, ...added]);
            }}
          >
            + Add action
          </button>
          <button
            type="button"
            className="btn btn-sm btn-outline-success text-nowrap"
            disabled={startingLeadFainted}
            onClick={() =>
              onActionsChange((current) => [
                ...current,
                {
                  id: `end-turn-${Date.now()}-${Math.random()}`,
                  actor: 'attacker',
                  type: 'end-turn',
                },
              ])
            }
          >
            + End of turn
          </button>
          <button
            type="button"
            className="btn btn-sm btn-outline-secondary text-nowrap"
            onClick={resetPlan}
          >
            Reset plan
          </button>
        </div>
      </div>

      {showAutoPlanSettings && (
        <Modal
          show
          onHide={() => setShowAutoPlanSettings(false)}
          aria-labelledby="auto-plan-settings-title"
          fullscreen="sm-down"
          scrollable
          animation={false}
        >
          <Modal.Header closeButton>
            <Modal.Title id="auto-plan-settings-title">Auto plan</Modal.Title>
          </Modal.Header>
          <Modal.Body>
            <p className="text-body-secondary">
              Choose how the planner searches, then start a new plan or continue
              from your entered turns.
            </p>
            <div className="mb-3">
              <label
                className="form-label fw-semibold"
                htmlFor="auto-plan-safety"
              >
                Safety
              </label>
              <select
                id="auto-plan-safety"
                className="form-select"
                aria-label="Auto plan safety"
                value={autoPlanSafety}
                onChange={(event) =>
                  setAutoPlanSafety(event.target.value as AutoPlanSafety)
                }
              >
                <option value="any">Allow risk</option>
                <option value="no-death">No deaths on any roll</option>
                <option value="crit-safe">No deaths, even on crits</option>
              </select>
              {autoPlanSafety === 'no-death' && !customOpponentMoves && (
                <p className="form-text mb-0">
                  Checks damage rolls for the three highest-ranked opponent
                  moves and ties, assuming moves hit. Critical hits and other
                  random effects can still cause a faint.
                </p>
              )}
            </div>
            {customOpponentMoves && (
              <div className="mb-3">
                <label
                  className="form-label fw-semibold"
                  htmlFor="auto-plan-opponent-moves"
                >
                  Opponent moves considered
                </label>
                <select
                  id="auto-plan-opponent-moves"
                  className="form-select"
                  value={opponentMoveMode}
                  onChange={(event) =>
                    setOpponentMoveMode(
                      event.target.value as
                        'default' | 'most-likely' | 'threshold',
                    )
                  }
                >
                  <option value="default">Top three and ties (default)</option>
                  <option value="most-likely">Most likely and ties</option>
                  <option value="threshold">
                    Minimum predicted probability
                  </option>
                </select>
                {opponentMoveMode === 'threshold' && (
                  <>
                    <label
                      className="form-label mt-2"
                      htmlFor="auto-plan-opponent-threshold"
                    >
                      Ignore moves below (%)
                    </label>
                    <input
                      id="auto-plan-opponent-threshold"
                      className="form-control"
                      type="number"
                      min={0}
                      max={100}
                      step="any"
                      value={opponentThresholdInput}
                      onChange={(event) =>
                        setOpponentThresholdInput(event.target.value)
                      }
                      aria-invalid={!validOpponentThreshold}
                      aria-describedby="auto-plan-opponent-help"
                    />
                    {!validOpponentThreshold && (
                      <p className="text-danger mb-0" role="alert">
                        Enter a percentage between 0 and 100.
                      </p>
                    )}
                  </>
                )}
                <p id="auto-plan-opponent-help" className="form-text mb-0">
                  {opponentMoveMode === 'default'
                    ? 'Checks the three highest-ranked moves and ties.'
                    : 'Other opponent moves may still cause a faint. If none meet the threshold, the most likely moves are checked.'}{' '}
                  Checks damage rolls assuming moves hit; critical hits and
                  other random effects can still cause a faint.
                </p>
              </div>
            )}
            <div className="mb-3">
              <label className="d-flex align-items-center gap-2">
                <input
                  type="checkbox"
                  checked={searchCounterSwitches}
                  onChange={(event) =>
                    setSearchCounterSwitches(event.target.checked)
                  }
                />
                Search switches to counters (experimental)
              </label>
              <p className="form-text mb-0">
                Tries direct switches and pivots to potential counters within
                the same search budget. Chip damage may help a counter finish.
                Switches and opponent responses still use the selected safety
                checks.
              </p>
            </div>
            <div className="mb-3">
              <label
                className="form-label fw-semibold"
                htmlFor="auto-plan-candidates"
              >
                Counter candidates per opponent
              </label>
              <select
                id="auto-plan-candidates"
                className="form-select"
                value={counterCandidateLimit}
                onChange={(event) =>
                  setCounterCandidateLimit(Number(event.target.value))
                }
              >
                {Array.from({ length: 10 }, (_, index) => index + 1).map(
                  (count) => (
                    <option key={count} value={count}>
                      {count}
                    </option>
                  ),
                )}
              </select>
              <p className="form-text mb-0">
                The planner tries this many counters first, then considers other
                candidates if needed. More candidates can take longer.
              </p>
            </div>
            <div className="mb-3">
              <label
                className="form-label fw-semibold"
                htmlFor="auto-plan-width"
              >
                Search width
              </label>
              <select
                id="auto-plan-width"
                className="form-select"
                aria-label="Auto plan search width"
                value={autoPlanWidth}
                onChange={(event) =>
                  setAutoPlanWidth(Number(event.target.value))
                }
              >
                <option value={1}>Fast (width 1)</option>
                <option value={3}>Balanced (width 3)</option>
                <option value={10}>Thorough (width 10)</option>
              </select>
              <p className="form-text mb-0">
                Wider searches consider more battle states and can take longer.
              </p>
            </div>
            <div className="mb-3">
              <label
                className="form-label fw-semibold"
                htmlFor="auto-plan-budget"
              >
                Search budget (nodes)
              </label>
              <input
                id="auto-plan-budget"
                className="form-control"
                type="number"
                min={1}
                max={Number.MAX_SAFE_INTEGER}
                step={1}
                value={searchBudgetInput}
                onChange={(event) => setSearchBudgetInput(event.target.value)}
                aria-invalid={!validSearchBudget}
                aria-describedby="auto-plan-budget-help"
              />
              <p id="auto-plan-budget-help" className="form-text mb-0">
                Maximum nodes for a full-width search. Larger budgets can take
                longer. Narrower searches and item trials use smaller limits;
                conditional branches share each search&apos;s limit.
              </p>
              {!validSearchBudget && (
                <p className="text-danger mb-0" role="alert">
                  Enter a positive whole number for the search budget.
                </p>
              )}
            </div>
            <div>
              <label
                className="form-label fw-semibold"
                htmlFor="auto-plan-continuation"
              >
                Continue with
              </label>
              <select
                id="auto-plan-continuation"
                className="form-select"
                value={continuationSetup}
                onChange={(event) =>
                  setContinuationSetup(event.target.value as 'fixed' | 'adjust')
                }
              >
                <option value="fixed">Current team and items</option>
                <option value="adjust">
                  Allow party additions and item changes
                </option>
              </select>
              <p className="form-text mb-0">
                Applies only when planning from your entered turns.
              </p>
            </div>
            {initialPartyState && (
              <p className="form-text mt-3 mb-0">
                The planner uses the carried party condition and held items.
              </p>
            )}
          </Modal.Body>
          <Modal.Footer>
            <button
              type="button"
              className="btn btn-outline-primary"
              onClick={() => runFullAutoPlan(true)}
              disabled={
                autoPlanRunning ||
                greedyComparisonRunning ||
                !validSearchBudget ||
                !validOpponentThreshold ||
                actions.length === 0
              }
            >
              Plan from here
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => runFullAutoPlan()}
              disabled={
                autoPlanRunning ||
                greedyComparisonRunning ||
                !validSearchBudget ||
                !validOpponentThreshold
              }
            >
              Auto plan battle
            </button>
          </Modal.Footer>
        </Modal>
      )}

      <details className="mb-3">
        <summary>Share plan summary</summary>
        <p className="small text-body-secondary mt-2 mb-2">
          Includes the current battle and plan, plus the inputs and result of
          the last auto plan. Generate it again after changing the plan.
        </p>
        <label className="d-flex align-items-center gap-2 small mb-2">
          <input
            type="checkbox"
            checked={includeDiagnosticDetails}
            onChange={(event) =>
              setIncludeDiagnosticDetails(event.target.checked)
            }
          />
          Include full search trace and conditional responses (may be large)
        </label>
        <label
          className="form-label small"
          htmlFor={`${importId}-expected-outcome`}
        >
          What should the battle result be?
        </label>
        <select
          id={`${importId}-expected-outcome`}
          className="form-select form-select-sm mb-2"
          value={diagnosticExpectedOutcome}
          onChange={(event) =>
            setDiagnosticExpectedOutcome(
              event.target.value === 'win'
                ? 'win'
                : event.target.value === 'specific-line'
                  ? 'specific-line'
                  : 'unspecified',
            )
          }
        >
          <option value="unspecified">Not specified</option>
          <option value="win">The battle should be winnable</option>
          <option value="specific-line">
            The current edited line is the intended line
          </option>
        </select>
        <label
          className="form-label small"
          htmlFor={`${importId}-reference-notes`}
        >
          Reference line notes
        </label>
        <textarea
          id={`${importId}-reference-notes`}
          className="form-control font-monospace mb-2"
          rows={3}
          value={diagnosticReferenceNotes}
          onChange={(event) => setDiagnosticReferenceNotes(event.target.value)}
          placeholder="Describe the intended sequence, where the opponent differs, or why the current line should work."
        />
        <div className="d-flex flex-wrap gap-2 mb-2">
          <button
            type="button"
            className="btn btn-sm btn-outline-secondary"
            onClick={() => {
              setDiagnosticText(
                formatPlanDiagnostic({
                  fightName: currentFightName,
                  input: autoPlanInput,
                  attacker: effectiveAttacker,
                  defender,
                  actions,
                  results,
                  attempt: lastAutoPlanAttempt,
                  includeDetails: includeDiagnosticDetails,
                  expectedOutcome:
                    diagnosticExpectedOutcome === 'unspecified'
                      ? undefined
                      : diagnosticExpectedOutcome,
                  referencePlanNotes: diagnosticReferenceNotes,
                }),
              );
              setCopyDiagnosticStatus('');
            }}
          >
            Generate summary
          </button>
          {diagnosticText && (
            <button
              type="button"
              className="btn btn-sm btn-outline-secondary"
              onClick={async () => {
                try {
                  if (!navigator.clipboard)
                    throw new Error('Clipboard unavailable');
                  await navigator.clipboard.writeText(diagnosticText);
                  setCopyDiagnosticStatus('Copied.');
                } catch {
                  setCopyDiagnosticStatus(
                    'Could not copy. Select the summary text and copy it manually.',
                  );
                }
              }}
            >
              Copy summary
            </button>
          )}
          {diagnosticText && (
            <button
              type="button"
              className="btn btn-sm btn-outline-secondary"
              onClick={() => {
                const blob = new Blob([diagnosticText], {
                  type: 'application/json',
                });
                const url = URL.createObjectURL(blob);
                const link = document.createElement('a');
                const safeFightName =
                  currentFightName
                    ?.trim()
                    .replace(/[^a-z0-9]+/gi, '-')
                    .replace(/^-|-$/g, '') || 'battle';
                link.href = url;
                link.download = `${safeFightName}-battle-plan-diagnostic.json`;
                document.body.appendChild(link);
                link.click();
                link.remove();
                URL.revokeObjectURL(url);
                setCopyDiagnosticStatus('Downloaded.');
              }}
            >
              Download summary
            </button>
          )}
        </div>
        {diagnosticText && (
          <textarea
            className="form-control font-monospace"
            aria-label="Plan summary"
            readOnly
            rows={10}
            value={diagnosticText}
            onFocus={(event) => event.currentTarget.select()}
          />
        )}
        {copyDiagnosticStatus && (
          <p role="status" className="small mt-2 mb-0">
            {copyDiagnosticStatus}
          </p>
        )}
      </details>

      {onImportDiagnostic && (
        <details className="mb-3">
          <summary>Open a plan summary</summary>
          <p className="small text-body-secondary mt-2">
            Open the saved battle and line separately from your current plan.
            Conditional responses and search traces are not restored.
          </p>
          <label className="form-label" htmlFor={`${importId}-file`}>
            Summary JSON file
          </label>
          <input
            id={`${importId}-file`}
            className="form-control mb-2"
            type="file"
            accept=".json,application/json"
            ref={importFileInput}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              setImportFile(file);
              if (file) setImportText('');
              setImportError('');
            }}
          />
          <label className="form-label" htmlFor={`${importId}-summary`}>
            Or paste summary JSON
          </label>
          <textarea
            id={`${importId}-summary`}
            className="form-control font-monospace mb-2"
            rows={4}
            value={importText}
            onChange={(event) => {
              setImportText(event.target.value);
              setImportFile(undefined);
              if (importFileInput.current) importFileInput.current.value = '';
              setImportError('');
            }}
          />
          <label className="form-label" htmlFor={`${importId}-line`}>
            Line to open
          </label>
          <select
            id={`${importId}-line`}
            className="form-select mb-2"
            value={importLine}
            onChange={(event) =>
              setImportLine(event.target.value === 'auto' ? 'auto' : 'current')
            }
          >
            <option value="current">Current edited line</option>
            <option value="auto">Last auto-planned line</option>
          </select>
          <button
            type="button"
            className="btn btn-sm btn-outline-primary"
            disabled={
              (!importFile && !importText.trim()) ||
              importLoading ||
              autoPlanRunning ||
              greedyComparisonRunning
            }
            onClick={async () => {
              setImportLoading(true);
              try {
                const text = importFile ? await importFile.text() : importText;
                onImportDiagnostic(importPlanDiagnostic(text, importLine));
              } catch (error) {
                setImportError(
                  error instanceof Error ? error.message : String(error),
                );
              } finally {
                setImportLoading(false);
              }
            }}
          >
            Open summary
          </button>
          {importError && (
            <p role="alert" className="text-danger mt-2 mb-0">
              {importError}
            </p>
          )}
        </details>
      )}

      {autoPlanProgress !== undefined && (
        <div className="battle-plan-progress">
          <div className="battle-plan-progress-heading">
            <div>
              <p className="fw-semibold mb-1">
                {autoPlanRunning
                  ? 'Planning your battle'
                  : 'Battle search complete'}
              </p>
              <p role="status" className="small text-body-secondary mb-0">
                {autoPlanProgress.message}
              </p>
            </div>
            {autoPlanRunning && (
              <button
                type="button"
                className="btn btn-sm btn-outline-secondary text-nowrap"
                onClick={() => {
                  autoPlanWorker.current?.terminate();
                  autoPlanWorker.current = null;
                  setProvisionalPlan(undefined);
                  setAutoPlanProgress(undefined);
                  setLastAutoPlanAttempt((attempt) =>
                    attempt
                      ? {
                          ...attempt,
                          status: 'cancelled',
                          error: 'Search cancelled.',
                        }
                      : attempt,
                  );
                  setAutoPlanSummary({
                    headline: 'Auto planning cancelled.',
                    notes: [],
                  });
                }}
              >
                Cancel auto plan
              </button>
            )}
          </div>
          {progressPercent !== undefined && (
            <p className="small fw-semibold mb-0" aria-hidden="true">
              {progressPercent}%
            </p>
          )}
          <div
            className="battle-plan-progress-track"
            role="progressbar"
            aria-label="Auto plan progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progressPercent}
          >
            <div
              className={`battle-plan-progress-indicator${autoPlanProgress.total === 0 && !autoPlanProgress.finished ? ' is-indeterminate' : ''}`}
              style={
                progressPercent === undefined
                  ? undefined
                  : { width: `${progressPercent}%` }
              }
            />
          </div>
          <p className="small text-body-secondary mb-0">
            {autoPlanProgress.total > 0 && (
              <>
                {autoPlanProgress.completed + autoPlanProgress.skipped} of{' '}
                {autoPlanProgress.total} possible checks settled (
                {autoPlanProgress.completed} completed,{' '}
                {autoPlanProgress.skipped} skipped).{' '}
              </>
            )}
            {autoPlanRunning &&
              'Checks vary in duration. Changes to the battle or plan require a new search.'}
          </p>
          {autoPlanRunning && provisionalPlan?.planKey === planKey && (
            <details>
              <summary>Provisional plan (search still running)</summary>
              <p className="small mb-1">
                Safety:{' '}
                {provisionalPlan.plan.safetyTierAchieved === 'crit-safe'
                  ? 'No deaths, even on crits'
                  : provisionalPlan.plan.safetyTierAchieved === 'no-death'
                    ? 'No deaths on any roll'
                    : 'Allow risk'}
                . This plan has not been applied and may improve.
              </p>
              {autoPlanInput.opponentMoves && (
                <p className="small mb-1">
                  Only the selected opponent responses are checked; other moves
                  may cause a faint.
                </p>
              )}
              {provisionalPlan.plan.startingAttackerId && (
                <p className="small mb-1">
                  Lead:{' '}
                  {attackerRoster.find(
                    (entry) =>
                      entry.id === provisionalPlan.plan.startingAttackerId,
                  )?.label ?? provisionalPlan.plan.startingAttackerId}
                </p>
              )}
              {Object.entries(provisionalPlan.plan.itemChanges).map(
                ([id, item]) => (
                  <p className="small mb-1" key={id}>
                    {attackerRoster.find((entry) => entry.id === id)?.label ??
                      id}
                    : {item ?? 'no item'}
                  </p>
                ),
              )}
              <ol className="small mb-0 ps-3">
                {provisionalPlan.plan.actions.map((action) => (
                  <li key={action.id}>{describeConditionalAction(action)}</li>
                ))}
              </ol>
              {provisionalPlan.plan.conditionalPlan && (
                <ConditionalPlanView
                  plan={provisionalPlan.plan.conditionalPlan}
                />
              )}
            </details>
          )}
        </div>
      )}

      {initialPartyState && (
        <p className="small text-body-secondary mb-0">
          Party condition is carried from the previous fight. The same lead
          stays active until it faints or you start a new plan. Auto plans use
          the carried HP, status, and held-item condition.
        </p>
      )}
      {startingLeadFainted && (
        <p role="alert" className="text-danger mb-0">
          The previous lead fainted. Choose an available starting Pokémon.
        </p>
      )}
      {originalLeadFainted && !startingLeadFainted && (
        <p className="small text-body-secondary mb-0">
          The previous lead fainted. Choose an available replacement.
        </p>
      )}
      {((onContinueFight && nextFightName) || previousFights.length > 0) && (
        <section
          aria-label="Continue to another fight"
          className="border-bottom pb-3"
        >
          <h3 className="h6">Fight sequence</h3>
          {currentFightName && (
            <p className="small mb-2">Current fight: {currentFightName}</p>
          )}
          {previousFights.length > 0 && (
            <details className="mb-2">
              <summary>Previous fights ({previousFights.length})</summary>
              <ol className="small mb-1">
                {previousFights.map((fight, index) => (
                  <li key={`${fight.name}-${index}`}>
                    <details>
                      <summary>{fight.name}</summary>
                      <ol>
                        {fight.results.map((result) => (
                          <li key={result.action.id}>
                            {result.action.type === 'move'
                              ? `${result.activePokemonLabel ?? result.action.actor}: ${result.action.move.name || 'no move'}`
                              : result.action.type === 'switch'
                                ? `${result.action.actor} switched to ${result.activePokemonLabel ?? result.action.targetPokemonId}`
                                : result.action.type === 'end-turn'
                                  ? 'End of turn'
                                  : `${result.action.actor}: state adjusted`}
                            {' — '}your HP {formatHpRange(result.attackerHp)},
                            opponent HP {formatHpRange(result.defenderHp)}
                          </li>
                        ))}
                      </ol>
                    </details>
                  </li>
                ))}
              </ol>
              <p className="small text-body-secondary mb-1">
                Previous fights are read-only snapshots. This sequence is not
                saved if you leave or reload the calculator.
              </p>
              {onStartNewSequence && (
                <button
                  type="button"
                  className="btn btn-sm btn-outline-secondary"
                  onClick={onStartNewSequence}
                >
                  Start a new plan
                </button>
              )}
            </details>
          )}
          {onContinueFight && nextFightName && (
            <>
              <p className="small mb-2">Next fight: {nextFightName}</p>
              <div className="d-flex flex-wrap gap-2">
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={continuationDisabled}
                  onClick={() => continueFight(false)}
                >
                  Continue without healing
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-outline-primary"
                  disabled={continuationDisabled}
                  onClick={() => continueFight(true)}
                >
                  Heal and continue
                </button>
              </div>
              <p className="small text-body-secondary mt-2 mb-0">
                Healing restores HP and held items and clears status; fainted
                Pokémon stay fainted.
              </p>
              {continuationError && (
                <p role="alert" className="text-danger mb-0">
                  {continuationError}
                </p>
              )}
            </>
          )}
        </section>
      )}

      {autoPlanSummary && (
        <div className="mb-3" role="status">
          {autoPlanSummary.headline && (
            <p className="fw-semibold mb-1">{autoPlanSummary.headline}</p>
          )}
          {autoPlanSummary.notes && autoPlanSummary.notes.length > 0 && (
            <ul className="small text-secondary mb-0 ps-3">
              {autoPlanSummary.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          )}
          {autoPlanSummary.conditionalPlan && (
            <details className="small mt-2">
              <summary>Show conditional safety-tier responses</summary>
              <p className="text-secondary mt-2 mb-1">
                The tree covers this matchup; the action list shows one
                representative branch. Use these responses if the opponent
                chooses differently.
              </p>
              <ConditionalPlanView plan={autoPlanSummary.conditionalPlan} />
            </details>
          )}
          {autoPlanSummary.decisionTrace &&
            autoPlanSummary.decisionTrace.length > 0 && (
              <details
                className="small mt-2"
                onToggle={(event) => {
                  setShowAutoPlanTrace(event.currentTarget.open);
                }}
              >
                <summary>
                  Show Auto Plan decision trace (
                  {autoPlanSummary.decisionTrace.length} branches)
                </summary>
                <div>
                  {showAutoPlanTrace && (
                    <ol className="mb-0 mt-2 ps-3">
                      {autoPlanSummary.decisionTrace.map((entry, index) => (
                        <li key={`${entry.decision}-${entry.option}-${index}`}>
                          <strong>{entry.status}</strong>: {entry.decision} —{' '}
                          {entry.option}; cost {entry.cost.toFixed(2)}
                          {entry.lowestSimulatedHp === undefined
                            ? ''
                            : `; lowest simulated HP ${entry.lowestSimulatedHp}`}
                          . {entry.reason}
                        </li>
                      ))}
                    </ol>
                  )}
                </div>
              </details>
            )}
        </div>
      )}

      {(greedyComparisonStatus?.planKey === planKey ||
        greedyComparison?.planKey === planKey) && (
        <section className="mb-3" aria-labelledby="auto-plan-comparison-title">
          <h3 id="auto-plan-comparison-title" className="h6">
            Side-by-side auto-plan comparison
          </h3>
          <p className="small text-body-secondary">
            The original #110 greedy planner uses this fight's roster and
            settings. It predates carried-party condition and future-opponent
            search, so those newer features are not included. Review its output
            below, then choose whether to replace your current plan with it.
          </p>
          {greedyComparisonStatus?.planKey === planKey &&
            greedyComparisonStatus.state === 'running' && (
              <p className="small" role="status">
                Running the original #110 planner…
              </p>
            )}
          {greedyComparisonStatus?.planKey === planKey &&
            greedyComparisonStatus.state === 'failed' && (
              <p className="small text-danger" role="alert">
                Original planner failed: {greedyComparisonStatus.message}
              </p>
            )}
          {greedyComparison?.planKey === planKey && (
            <div className="row g-3">
              <div className="col-md-6">
                <h4 className="h6">Current plan</h4>
                {actions.length === 0 ? (
                  <p className="small text-body-secondary">
                    No actions in the current plan.
                  </p>
                ) : (
                  <ol className="small ps-3">
                    {actions.map((action) => (
                      <li key={action.id}>
                        {describeConditionalAction(action)}
                      </li>
                    ))}
                  </ol>
                )}
              </div>
              <div className="col-md-6">
                <h4 className="h6">Original #110 greedy planner</h4>
                <p className="small mb-1">
                  <strong>Outcome:</strong>{' '}
                  {greedyComparison.plan.outcome === 'guaranteed-ko'
                    ? 'Guaranteed KO'
                    : greedyComparison.plan.outcome === 'risky-ko'
                      ? 'Risky KO'
                      : 'No KO found'}
                  {' · '}
                  {greedyComparison.plan.turns} turns
                  {greedyComparison.plan.startingAttackerId && (
                    <>
                      {' · '}Lead:{' '}
                      {attackerRosterWithItems.find(
                        (entry) =>
                          entry.id === greedyComparison.plan.startingAttackerId,
                      )?.label ?? greedyComparison.plan.startingAttackerId}
                    </>
                  )}
                </p>
                <p className="small mb-1">
                  <strong>Item changes:</strong>{' '}
                  {Object.entries(greedyComparison.plan.itemChanges).length ===
                  0
                    ? 'None'
                    : Object.entries(greedyComparison.plan.itemChanges)
                        .map(([id, item]) => {
                          const label =
                            attackerRosterWithItems.find(
                              (entry) => entry.id === id,
                            )?.label ?? id;
                          return `${label}: ${item ?? 'No item'}`;
                        })
                        .join('; ')}
                </p>
                {greedyComparison.plan.actions.length > 0 ? (
                  <ol className="small ps-3">
                    {greedyComparison.plan.actions.map((action) => (
                      <li key={action.id}>
                        {describeConditionalAction(action)}
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="small text-body-secondary">
                    The original planner found no actions.
                  </p>
                )}
                {greedyComparison.plan.notes.length > 0 && (
                  <ul className="small text-body-secondary ps-3 mb-0">
                    {greedyComparison.plan.notes.map((note) => (
                      <li key={note}>{note}</li>
                    ))}
                  </ul>
                )}
                <button
                  type="button"
                  className="btn btn-sm btn-outline-primary mt-2"
                  onClick={() => {
                    if (confirmReplace()) {
                      applyAutoPlan(greedyComparison.plan, false, true);
                    }
                  }}
                  disabled={
                    autoPlanRunning ||
                    greedyComparison.plan.actions.length === 0
                  }
                >
                  Use #110 plan
                </button>
              </div>
            </div>
          )}
        </section>
      )}

      <section className="battle-plan-party mb-4" aria-label="Your party">
        <h3 className="h6 mb-2">Your party</h3>
        <table className="table table-sm align-middle mb-0">
          <thead>
            <tr className="small text-secondary">
              <th scope="col">Pokémon</th>
              <th scope="col">Held item</th>
              {initialPartyState && (
                <th scope="col">Condition after this plan</th>
              )}
            </tr>
          </thead>
          <tbody>
            {attackerRosterWithItems
              .filter(
                (entry) =>
                  entry.source === 'party' ||
                  (entry.source === 'current' &&
                    entry.id === activeStartingIds.attacker),
              )
              .map((entry) => {
                const saved = attackerRoster.find(
                  (original) => original.id === entry.id,
                )?.combatant.item;
                const state = simulation.partyState[entry.id];
                const held = state ? state.item : entry.combatant.item;
                return (
                  <tr key={entry.id}>
                    <th scope="row" className="fw-semibold">
                      <span className="d-inline-flex align-items-center gap-2">
                        <PokemonSprite
                          className="battle-plan-party-sprite"
                          name={entry.combatant.species || entry.combatant.name}
                          alt=""
                        />
                        {entry.label}
                        {entry.id === activeStartingIds.attacker && (
                          <span className="small fw-normal text-secondary">
                            Lead
                          </span>
                        )}
                      </span>
                    </th>
                    <td>
                      {held !== saved ? (
                        <>
                          <span className="fw-semibold">
                            {held || 'No item'}
                          </span>
                          <span className="small text-secondary ms-2">
                            was <s>{saved || 'no item'}</s>
                          </span>
                        </>
                      ) : (
                        held || <span className="text-secondary">No item</span>
                      )}
                      {state?.itemState === 'consumed' && ' (consumed)'}
                      {state?.itemState === 'maybe-consumed' &&
                        ' (possibly consumed)'}
                    </td>
                    {initialPartyState && (
                      <td>
                        {state?.maxHp === undefined
                          ? 'HP not calculated'
                          : `${formatHpRange(state.hp)} / ${state.maxHp} HP`}
                        {state?.status ? ` · ${statusLabel(state.status)}` : ''}
                      </td>
                    )}
                  </tr>
                );
              })}
          </tbody>
        </table>
        {onAddPartyMember && (
          <div className="mt-3">
            {partyMemberIds.size >= 6 ? (
              <p className="small text-body-secondary mb-0">
                Your party is full.
              </p>
            ) : addablePartyMembers.length === 0 ? (
              <p className="small text-body-secondary mb-0">
                No Pokémon available to add from your box.
              </p>
            ) : (
              <div className="d-flex flex-wrap align-items-end gap-2">
                <label className="small">
                  Add from box
                  <select
                    className="form-select form-select-sm"
                    value={partyAdditionId}
                    onChange={(event) => {
                      setPartyAdditionId(event.target.value);
                      setPartyAdditionError(undefined);
                    }}
                  >
                    <option value="">Select Pokémon</option>
                    {addablePartyMembers.map((entry) => (
                      <option key={entry.id} value={entry.id}>
                        {entry.label}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  className="btn btn-sm btn-outline-primary"
                  disabled={
                    !addablePartyMembers.some(
                      (entry) => entry.id === partyAdditionId,
                    )
                  }
                  onClick={() => {
                    const error = onAddPartyMember(partyAdditionId);
                    setPartyAdditionError(error);
                    if (!error) setPartyAdditionId('');
                  }}
                >
                  Add to party
                </button>
              </div>
            )}
            {partyAdditionError && (
              <p role="alert" className="small text-danger mt-2 mb-0">
                {partyAdditionError}
              </p>
            )}
          </div>
        )}
      </section>

      <ol className="battle-plan-list list-unstyled m-0 p-0 d-grid gap-3">
        {turns.map((turn, turnIndex) => (
          <li
            key={turn.number}
            className="battle-plan-turn border rounded-3 overflow-hidden shadow-sm"
            aria-label={`Turn ${turn.number}`}
          >
            <div className="d-flex align-items-center gap-2 px-3 py-2 bg-dark text-white">
              <strong className="me-auto">
                Turn {turn.number}
                {turn.summaryIndex !== undefined &&
                  (() => {
                    const end = actions[turn.summaryIndex];
                    return end.type === 'end-turn' && end.replacement
                      ? ' · Forced switch'
                      : '';
                  })()}
              </strong>
              <button
                type="button"
                className="battle-plan-turn-action btn btn-sm btn-outline-light"
                onClick={() => reorderTurn(turnIndex, -1)}
                disabled={turnIndex === 0}
                aria-label={`Move turn ${turn.number} up`}
              >
                ↑
              </button>
              <button
                type="button"
                className="battle-plan-turn-action btn btn-sm btn-outline-light"
                onClick={() => reorderTurn(turnIndex, 1)}
                disabled={turnIndex === turns.length - 1}
                aria-label={`Move turn ${turn.number} down`}
              >
                ↓
              </button>
              <button
                type="button"
                className="battle-plan-turn-action btn btn-sm btn-outline-danger"
                onClick={() => {
                  const ids = new Set(
                    turn.stepIndices.map((index) => actions[index].id),
                  );
                  if (turn.summaryIndex !== undefined)
                    ids.add(actions[turn.summaryIndex].id);
                  onActionsChange((current) =>
                    current.filter((item) => !ids.has(item.id)),
                  );
                }}
                aria-label={`Remove turn ${turn.number}`}
                title="Remove turn"
              >
                ×
              </button>
            </div>
            <div className="battle-plan-turn-steps p-2 p-sm-3">
              {turn.stepIndices
                .filter((index) => {
                  const step = actions[index];
                  return step.type !== 'state' || Boolean(step.itemChanges);
                })
                .map((index) => renderStep(actions[index], index))}
            </div>
            {renderTurnFooter(turn)}
          </li>
        ))}
      </ol>
    </section>
  );

  // One bar per turn: each action's outcome, then end-of-turn residuals, then one HP bar per side.
  function renderTurnFooter(turn: {
    number: number;
    stepIndices: number[];
    summaryIndex?: number;
  }) {
    const summary =
      turn.summaryIndex !== undefined ? results[turn.summaryIndex] : undefined;
    const lastIndex = turn.summaryIndex ?? turn.stepIndices.at(-1);
    const lastActionIndex = turn.stepIndices
      .filter((index) => {
        const step = actions[index];
        return !(step.type === 'state');
      })
      .at(-1);
    const last = lastIndex !== undefined ? results[lastIndex] : undefined;
    if (!last) return null;

    const lines = turn.stepIndices.map((index) => ({
      action: actions[index],
      step: results[index],
    }));
    const firstActor =
      lines.find(
        ({ action }) => action.type === 'move' || action.type === 'switch',
      )?.action.actor ?? 'attacker';
    const summarySides: BattlePlanActor[] = [
      firstActor,
      firstActor === 'attacker' ? 'defender' : 'attacker',
    ];
    const activeIdAt = (side: BattlePlanActor, index: number) =>
      actions.slice(0, index + 1).reduce((id, action) => {
        if (action.actor !== side) return id;
        if (action.type === 'switch') return action.targetPokemonId;
        if (action.type === 'move' && action.pokemonId) return action.pokemonId;
        return id;
      }, activeStartingIds[side]);

    const gainsFor = (side: BattlePlanActor): HpRangeBarGain[] => {
      const currentId = activeIdAt(side, lastIndex!);
      const hpFor = (index: number) =>
        side === 'attacker'
          ? results[index].attackerHp
          : results[index].defenderHp;
      const indices = [
        ...turn.stepIndices,
        ...(turn.summaryIndex !== undefined ? [turn.summaryIndex] : []),
      ];
      return indices.flatMap((index) => {
        const hp = hpFor(index);
        const unchanged = indices
          .filter((later) => later > index)
          .every((later) => {
            const next = hpFor(later);
            return (
              activeIdAt(side, later) === currentId &&
              next.min === hp.min &&
              next.max === hp.max
            );
          });
        if (!unchanged || activeIdAt(side, index) !== currentId) return [];
        return results[index].healing
          .filter((gain) => gain.pokemonId === currentId)
          .map((gain) => ({
            label: gain.source,
            amount: gain.amount.min,
            maxAmount: gain.amount.max,
            kind: 'heal',
          }));
      });
    };

    // Max HP is only known for a side once it has been the target of a step.
    const maxHpFor = (side: BattlePlanActor): number => {
      const known = last.maxHp[side];
      if (known) return known;
      const residualMax = summary?.residual?.[side]?.maxHp;
      if (residualMax) return residualMax;
      for (const { action, step } of [...lines].reverse()) {
        if (
          step &&
          !step.error &&
          step.targetMaxHp > 0 &&
          (action.type === 'move'
            ? action.actor !== side
            : action.actor === side)
        ) {
          return step.targetMaxHp;
        }
      }
      return 0;
    };

    return (
      <div className="battle-plan-summary d-flex align-items-start gap-3 p-2 p-sm-3 border-top bg-body-tertiary">
        <div className="flex-grow-1 d-grid gap-2">
          <div
            className="d-flex flex-wrap align-items-end gap-2 small fw-semibold text-secondary"
            role="group"
            aria-label={`Turn ${turn.number} field`}
          >
            {(
              [
                {
                  key: 'weather',
                  label: 'Weather',
                  options: WEATHER_OPTIONS,
                  current: last.field.weather,
                },
                {
                  key: 'terrain',
                  label: 'Terrain',
                  options: TERRAIN_OPTIONS,
                  current: last.field.terrain,
                },
              ] as const
            ).map(({ key, label, options, current }) => {
              const attackerState = turn.stepIndices
                .map((index) => actions[index])
                .find(
                  (item): item is BattlePlanStateAction =>
                    item.type === 'state' &&
                    item.source === 'turn' &&
                    item.actor === 'attacker',
                );
              return (
                <label key={key} className="d-grid">
                  <span>{label}</span>
                  <select
                    className="form-select form-select-sm"
                    value={attackerState?.[key] ?? ''}
                    aria-label={`Turn ${turn.number} ${key}`}
                    onChange={(event) =>
                      setTurnState(turn, 'attacker', {
                        [key]: (event.target.value ||
                          undefined) as BattlePlanStateAction[typeof key],
                      })
                    }
                  >
                    <option value="">
                      {attackerState?.[key] === undefined && current
                        ? current
                        : '—'}
                    </option>
                    <option value="none">None</option>
                    {options.map((option) => (
                      <option key={option} value={option}>
                        {option}
                      </option>
                    ))}
                  </select>
                </label>
              );
            })}
          </div>
          {(() => {
            const itemEvents = [
              ...turn.stepIndices,
              ...(turn.summaryIndex !== undefined ? [turn.summaryIndex] : []),
            ].flatMap((index) => results[index]?.itemEvents ?? []);
            return (
              itemEvents.length > 0 && (
                <ul
                  className="list-unstyled small mb-0 d-grid gap-1"
                  aria-label={`Turn ${turn.number} item effects`}
                >
                  {itemEvents.map((event, eventIndex) => (
                    <li
                      key={`${eventIndex}-${event}`}
                      className="text-secondary"
                    >
                      {event}
                    </li>
                  ))}
                </ul>
              )
            );
          })()}
          <div className="battle-plan-summary-sides">
            {summarySides.map((side) => {
              const hp =
                side === 'attacker' ? last.attackerHp : last.defenderHp;
              const maxHp = maxHpFor(side);
              const label =
                summary?.residual?.[side]?.label ??
                getActiveRosterEntry(side, lastIndex!)?.label ??
                side;
              if (maxHp <= 0) return null;
              return (
                <div key={side} className="small p-2 border rounded-2 bg-body">
                  <PlannerHpRange
                    range={hp}
                    maxHp={maxHp}
                    label={label}
                    losses={toLosses(summary?.residual?.[side])}
                    gains={gainsFor(side)}
                  />
                  {lastActionIndex !== undefined &&
                    (() => {
                      const turnState = turn.stepIndices
                        .map((index) => actions[index])
                        .find(
                          (item): item is BattlePlanStateAction =>
                            item.type === 'state' &&
                            item.source === 'turn' &&
                            item.actor === side,
                        );
                      const predicted = (
                        side === 'attacker'
                          ? results[lastActionIndex].attackerHp
                          : results[lastActionIndex].defenderHp
                      ).max;
                      const stageResult =
                        results[lastIndex!]?.boosts[
                          getActiveRosterEntry(side, lastIndex!)?.id ?? ''
                        ];
                      const currentStatus =
                        results[lastIndex!]?.statuses[
                          getActiveRosterEntry(side, lastIndex!)?.id ?? ''
                        ];
                      return (
                        <details className="mt-2" open={Boolean(turnState)}>
                          <summary className="small fw-semibold text-secondary">
                            Adjust HP &amp; stats{turnState ? ' ✓' : ''}
                          </summary>
                          <div className="d-flex flex-wrap align-items-end gap-2 mt-2">
                            <label className="d-grid small fw-semibold text-secondary">
                              <span>HP</span>
                              <input
                                className="form-control form-control-sm battle-plan-number"
                                type="number"
                                min="0"
                                max={maxHp}
                                value={turnState?.hp ?? ''}
                                placeholder={`${predicted}`}
                                aria-label={`Turn ${turn.number} ${side} actual HP`}
                                onChange={(event) =>
                                  setTurnState(turn, side, {
                                    hp:
                                      event.target.value === ''
                                        ? undefined
                                        : Math.max(
                                            0,
                                            Math.floor(
                                              Number(event.target.value),
                                            ) || 0,
                                          ),
                                  })
                                }
                              />
                            </label>
                            <label className="d-grid small fw-semibold text-secondary">
                              <span>Status</span>
                              <select
                                className="form-select form-select-sm"
                                value={turnState?.status ?? ''}
                                aria-label={`Turn ${turn.number} ${side} status`}
                                onChange={(event) =>
                                  setTurnState(turn, side, {
                                    status: (event.target.value ||
                                      undefined) as BattlePlanStateAction['status'],
                                  })
                                }
                              >
                                <option value="">
                                  {turnState?.status === undefined &&
                                  currentStatus
                                    ? `${currentStatus}`
                                    : '—'}
                                </option>
                                <option value="none">None</option>
                                {STATUS_OPTIONS.map((option) => (
                                  <option
                                    key={option.value}
                                    value={option.value}
                                  >
                                    {option.label}
                                  </option>
                                ))}
                              </select>
                            </label>
                            {BOOST_STATS.map(({ id, label: statLabel }) => (
                              <label
                                key={id}
                                className="d-grid small fw-semibold text-secondary"
                              >
                                <span>{statLabel}</span>
                                <select
                                  className="form-select form-select-sm"
                                  value={turnState?.boosts?.[id] ?? ''}
                                  aria-label={`Turn ${turn.number} ${side} ${statLabel} stage`}
                                  onChange={(event) => {
                                    const rest = { ...turnState?.boosts };
                                    delete rest[id];
                                    const boosts =
                                      event.target.value === ''
                                        ? rest
                                        : {
                                            ...rest,
                                            [id]: Number(event.target.value),
                                          };
                                    setTurnState(turn, side, {
                                      boosts:
                                        Object.keys(boosts).length > 0
                                          ? boosts
                                          : undefined,
                                    });
                                  }}
                                >
                                  <option value="">
                                    {turnState?.boosts?.[id] === undefined &&
                                    stageResult?.[id]
                                      ? `${stageResult[id]! > 0 ? '+' : ''}${stageResult[id]}`
                                      : '—'}
                                  </option>
                                  {Array.from(
                                    { length: 13 },
                                    (_, i) => i - 6,
                                  ).map((stage) => (
                                    <option key={stage} value={stage}>
                                      {stage > 0 ? `+${stage}` : stage}
                                    </option>
                                  ))}
                                </select>
                              </label>
                            ))}
                          </div>
                        </details>
                      );
                    })()}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    );
  }

  function renderStep(action: BattlePlanAction, index: number) {
    const result = results[index];
    const skipped =
      action.type === 'move' &&
      (Boolean(action.move.skipped) ||
        (result?.action.type === 'move' &&
          Boolean(result.action.move.skipped)));
    const actorEntry = getActiveRosterEntry(action.actor, index);
    const actor =
      actorEntry?.combatant ??
      (action.actor === 'attacker' ? effectiveAttacker : defender);
    const movePreviews =
      action.type === 'move' ? getMovePreviews(action, index) : [];
    const aiInput =
      action.actor === 'defender' && action.type === 'move'
        ? getAiInput(index)
        : undefined;
    const aiGraph = aiInput ? predictAiGraph(aiInput) : undefined;
    const aiPredictions = aiGraph?.moves ?? [];
    const topAiPrediction = aiPredictions[0];
    const selectedAiPrediction =
      action.type === 'move'
        ? aiPredictions.find(
            (prediction) => prediction.name === action.move.name,
          )
        : undefined;
    const aiSwitchOrder =
      action.actor === 'defender' && action.type === 'switch'
        ? getAiSwitchOrder(index)
        : [];
    const aiSwitchTop = aiSwitchOrder[0];
    const aiSwitchChoice = defenderRoster.find(
      (entry) => entry.id === aiSwitchTop?.id,
    );
    if (action.type === 'state' && action.itemChanges) {
      return (
        <div key={action.id} className="small mb-2">
          {Object.entries(action.itemChanges).map(([id, item]) => (
            <div key={id}>
              {attackerRosterWithItems.find((entry) => entry.id === id)
                ?.label ?? id}
              : {item ? `give ${item}` : 'remove held item'}
            </div>
          ))}
        </div>
      );
    }
    if (action.type === 'end-turn' || action.type === 'state') {
      return null;
    }
    return (
      <div
        key={action.id}
        className={`battle-plan-row battle-plan-step row g-2 align-items-start flex-wrap p-2 p-sm-3 border rounded-3 bg-body-tertiary${result?.isKo ? ' border-success-subtle bg-success-subtle' : ''}${result?.canKo && !result.error ? ' border-warning bg-warning-subtle' : ''}${result?.error ? ' border-danger-subtle bg-danger-subtle' : ''}`}
      >
        <div className="position-relative col-auto align-self-center">
          <PokemonSprite
            className="battle-plan-sprite"
            name={actor.species || actor.name}
            alt={actor.name || actor.species}
          />
          {actor.item && actorEntry && (
            <HeldItemOverlay
              item={actor.item}
              state={result?.items[actorEntry.id] ?? 'held'}
            />
          )}
        </div>
        <div className="battle-plan-action col d-flex flex-nowrap align-items-start gap-2">
          <div className="d-flex flex-column gap-2">
            <label className="d-grid flex-shrink-0 small fw-semibold text-secondary">
              <span>Actor</span>
              <select
                value={action.actor}
                onChange={(event) => {
                  const actor = event.target.value as BattlePlanActor;
                  if (action.type === 'move') {
                    const planned =
                      !action.move.name && actor === 'defender'
                        ? createPlannedAction(actor, index)
                        : undefined;
                    updateAction(action.id, {
                      actor,
                      type: 'move',
                      move:
                        planned?.type === 'move' ? planned.move : action.move,
                    });
                  } else {
                    updateAction(action.id, {
                      actor,
                      type: 'switch',
                      targetPokemonId: action.targetPokemonId,
                    });
                    if (actor === 'attacker') {
                      onAttackerRosterSelectionChange?.(action.targetPokemonId);
                    }
                  }
                }}
                className="form-select form-select-sm"
              >
                <option value="attacker">
                  Attacker:{' '}
                  {getActiveRosterEntry('attacker', index)?.label ||
                    attacker.name}
                </option>
                <option value="defender">
                  Defender:{' '}
                  {getActiveRosterEntry('defender', index)?.label ||
                    defender.name}
                </option>
              </select>
            </label>
            <label className="d-grid flex-shrink-0 small fw-semibold text-secondary">
              <span>Action</span>
              <select
                value={action.type === 'move' && skipped ? 'skip' : action.type}
                onChange={(event) => {
                  if (event.target.value === 'switch') {
                    const activeId = getActiveRosterEntry(
                      action.actor,
                      index,
                    )?.id;
                    const targetId =
                      getSwitchOptions(action.actor, index)[0]?.name ??
                      activeId ??
                      '';
                    updateAction(action.id, {
                      actor: action.actor,
                      type: 'switch',
                      targetPokemonId: targetId,
                    });
                    if (action.actor === 'attacker') {
                      onAttackerRosterSelectionChange?.(targetId);
                    }
                  } else if (event.target.value === 'skip') {
                    if (action.type === 'move')
                      updateMove(action.id, { skipped: true });
                    else
                      updateAction(action.id, {
                        actor: action.actor,
                        type: 'move',
                        move: { ...createPlannerMove(), skipped: true },
                      });
                  } else if (action.type === 'move') {
                    updateMove(action.id, { skipped: false });
                  } else {
                    updateAction(action.id, {
                      actor: action.actor,
                      type: 'move',
                      move: createPlannerMove(),
                    });
                  }
                }}
                className="form-select form-select-sm"
              >
                <option value="move" disabled={result?.flinched}>
                  Move
                </option>
                <option value="skip">
                  {result?.flinched
                    ? 'No move (flinched)'
                    : plannerStatusOf(action.actor, index)
                      ? `No move (${statusLabel(plannerStatusOf(action.actor, index))})`
                      : 'No move'}
                </option>
                <option
                  value="switch"
                  disabled={
                    Boolean(initialPartyState) &&
                    getSwitchOptions(action.actor, index).length === 0
                  }
                >
                  Switch
                </option>
              </select>
            </label>
          </div>
          {action.type === 'switch' ? (
            <label className="col d-grid small fw-semibold text-secondary">
              <span>Switch to</span>
              {aiSwitchChoice && (
                <span
                  className="small fw-normal text-success mt-1"
                  role="status"
                >
                  Run &amp; Bun AI would send in {aiSwitchChoice.label}
                  {aiSwitchTop ? ` because ${aiSwitchTop.reason}` : ''}
                  {action.targetPokemonId === aiSwitchChoice.id
                    ? '. Pre-selected.'
                    : '.'}
                </span>
              )}
              <SearchableTypePicker
                value={action.targetPokemonId}
                options={getSwitchOptions(action.actor, index)}
                onSelect={(targetPokemonId) => {
                  updateAction(action.id, {
                    actor: action.actor,
                    type: 'switch',
                    targetPokemonId,
                  });
                  if (action.actor === 'attacker') {
                    onAttackerRosterSelectionChange?.(targetPokemonId);
                  }
                }}
                ariaLabel={`Plan step ${index + 1} switch target`}
                placeholder="— Select Pokémon —"
                filterOptions={filterSwitchPokemonOptions}
                getTypes={(option) => option.types}
                getDisplayName={(option) => option.displayName}
                renderLeading={(option) => (
                  <PokemonSprite
                    className="battle-plan-switch-sprite"
                    name={option.species}
                    alt=""
                  />
                )}
                getGroup={(option) => option.group}
                emptyMessage="No switch targets found"
              />
            </label>
          ) : (
            <>
              <div
                className="col d-grid small fw-semibold text-secondary"
                role="group"
                aria-label="Move"
              >
                <span>Move</span>
                {topAiPrediction && (
                  <span
                    className="small fw-normal text-success mt-1"
                    role="status"
                  >
                    Run &amp; Bun AI suggests {topAiPrediction.name} (
                    {Math.round(topAiPrediction.chance * 100)}%).
                    {!skipped && action.move.name === topAiPrediction.name
                      ? ' Pre-selected.'
                      : !skipped && selectedAiPrediction
                        ? ` ${action.move.name} has a ${Math.round(selectedAiPrediction.chance * 100)}% chance.`
                        : ''}
                  </span>
                )}
                {aiGraph && <AiDecisionGraph graph={aiGraph} />}
                {movePreviews.length > 0 && (
                  <div
                    className="battle-plan-move-previews d-flex flex-nowrap w-100 gap-1 mt-1"
                    aria-label="Move damage previews"
                  >
                    {movePreviews.map(({ option, breakdown }) => {
                      const details = breakdown.details;
                      const isSelected =
                        action.move.name === option.name && !skipped;
                      return (
                        <button
                          key={option.name}
                          type="button"
                          className={`battle-plan-move-preview btn btn-sm d-grid gap-1 text-start fw-normal${isSelected ? ' btn-success' : ' btn-outline-secondary text-body'}`}
                          aria-pressed={isSelected}
                          disabled={result?.flinched}
                          onClick={() =>
                            updateMove(action.id, {
                              name: option.name,
                              skipped: false,
                            })
                          }
                        >
                          <span
                            className={`d-flex justify-content-between gap-2 small${isSelected ? ' text-white' : ''}`}
                          >
                            <strong>{option.name}</strong>
                            <span
                              className={`fw-normal${isSelected ? ' text-white' : ' text-body'}`}
                            >
                              {option.category} ·{' '}
                              {option.basePower > 0
                                ? `${option.basePower} BP`
                                : 'Status'}
                            </span>
                          </span>
                          <strong
                            className={
                              isSelected ? 'text-white' : 'text-success'
                            }
                          >
                            {breakdown.error
                              ? 'Unavailable'
                              : (breakdown.result?.rangeText ?? 'Unavailable')}
                          </strong>
                          {details && (
                            <span
                              className={`d-block small fw-normal lh-sm${isSelected ? ' text-white' : ' text-body'}`}
                            >
                              {details.percentRange.min.toFixed(1)}-
                              {details.percentRange.max.toFixed(1)}% dmg · Avg{' '}
                              {details.averageDamage.toFixed(1)}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
              <div className="d-flex flex-column gap-2 h-100">
                <label className="d-flex align-items-center gap-1 text-nowrap">
                  <input
                    type="checkbox"
                    checked={action.move.isCrit}
                    onChange={(event) =>
                      updateMove(action.id, { isCrit: event.target.checked })
                    }
                  />
                  Crit
                </label>
                <label className="d-flex align-items-center gap-1 text-nowrap">
                  <input
                    className="form-control form-control-sm"
                    type="number"
                    min="1"
                    max="10"
                    value={action.move.hits}
                    onChange={(event) =>
                      updateMove(action.id, {
                        hits: Number(event.target.value) || 1,
                      })
                    }
                  />
                  <span>Hits</span>
                </label>
                <label className="d-flex align-items-center gap-1 text-nowrap">
                  <input
                    type="checkbox"
                    checked={Boolean(action.move.useZ)}
                    disabled={generation < 7}
                    onChange={(event) =>
                      updateMove(action.id, {
                        useZ: event.target.checked,
                        useMax: event.target.checked
                          ? false
                          : action.move.useMax,
                      })
                    }
                  />
                  Z
                </label>
                <label className="d-flex align-items-center gap-1 text-nowrap">
                  <input
                    type="checkbox"
                    checked={Boolean(action.move.useMax)}
                    disabled={generation < 8}
                    onChange={(event) =>
                      updateMove(action.id, {
                        useMax: event.target.checked,
                        useZ: event.target.checked ? false : action.move.useZ,
                      })
                    }
                  />
                  Max
                </label>
              </div>
            </>
          )}
        </div>
      </div>
    );
  }
}
