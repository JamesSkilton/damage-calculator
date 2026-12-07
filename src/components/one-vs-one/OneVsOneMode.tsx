import { useEffect, useMemo, useRef, useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import type { AppShellContext } from '../AppShell';
import CombatantPanel from '../combatant/CombatantPanel';
import {
  createTeamDraft,
  setTeamGeneration,
} from '../combatant/shared/combatantDraft';
import { createBattleFieldDraft } from '../combatant/shared/battleFieldDraft';
import {
  createCombatantMovesState,
  applyCombatantMovesGeneration,
  setCombatantMoveSlot,
} from '../combatant/moves/combatantMovesState';
import {
  createMoveDraft,
  createMoveDraftForGeneration,
  getDefaultMoveHits,
  setMoveName,
  setMoveCrit,
  setMoveHits,
} from '../combatant/moves/moveDraft';
import type { MoveDraft } from '../combatant/moves/moveDraft';
import { applyImportedPokemonSet } from '../combatant/shared/combatantDraft';
import { parsePokemonSets } from '../../import/pokemonSetParser';
import { runtimeConfig } from '../../config/runtimeConfig';
import { createHttpPresetLibraryRepository } from '../../presets/remote/httpRepository';
import { useUserPresetLibrary } from '../../presets/remote/useUserPresetLibrary';
import { applyLibraryBaseStats } from '../../presets/baseStats';
import { groupPresetsByTrainer } from '../preset-manager/presetManagerUtils';
import { Link } from 'react-router-dom';
import { serializePokemonSet } from '../../import/pokemonSetSerializer';
import {
  loadDeathBoxPokemonSetIds,
  loadImportedPokemonSets,
  loadPartyPokemonSetIds,
  mergeImportedPokemonSets,
  removeImportedPokemonSet,
  saveImportedPokemonSets,
  savePartyPokemonSetIds,
} from '../../import/pokemonSetStorage';
import type { ImportedPokemonSet } from '../../import/pokemonSet';
import type { PokemonPreset } from '../../import/legacySets/legacyPresetCatalog';
import {
  getPresetTrainerGroups,
  getPokemonPresets,
} from '../../import/legacySets/legacyPresetCatalog';
import { buildMoveCatalog } from '../combatant/moves/moveCatalog';
import { buildSpeciesCatalog } from '../combatant/species/speciesCatalog';
import BattleFieldControls from './BattleFieldControls';
import PokemonSetTools from './PokemonSetTools';
import BattleResultPanel from './BattleResultPanel';
import BattlePlanner, {
  type PreviousFight,
} from '../battle-planner/BattlePlanner';
import type {
  BattlePlanAction,
  BattlePlanPartyState,
  BattlePlanRosterEntry,
} from 'domain/battlePlan';
import type { BattleCombatant } from 'domain/index';
import Party from '../party/Party';
import DefenderPresetRoster from './DefenderPresetRoster';
import { loadOneVsOneProgress, saveOneVsOneProgress } from './oneVsOneProgress';
import { buildBattleCalcBreakdowns } from 'adapters/battleCalc';
import {
  movePowerMap,
  RUN_AND_BUN_MOVE_POWERS,
} from '../../presets/movePowers';
import { loadKnownPresetLibraryCaches } from '../../presets/remote/presetLibraryCache';
import { replaceActivePokemonInPlanSegment } from 'adapters/battlePlan';
import { evaluateBoxMatchup, type BoxMatchup } from 'adapters/boxMatchup';
import {
  loadMatchupSettings,
  saveMatchupSettings,
} from '../../import/matchupSettingsStorage';
import './OneVsOneMode.scss';

type PlannerAttackerEdit = {
  combatant: BattleCombatant;
  moves: MoveDraft[];
};

type DefenderPreview = {
  combatant: BattleCombatant;
  moves: readonly MoveDraft[];
  trainerName?: string;
  importedSetId?: string;
  presetId?: string;
};

type FightSequence = {
  progressKey: string;
  roster: readonly BattlePlanRosterEntry[];
  partyState: BattlePlanPartyState;
  leadId: string;
  selectedLeadId: string;
  healed: boolean;
  previousFights: readonly PreviousFight[];
};

export default function OneVsOneMode() {
  const {
    generation,
    presetLibraryId,
    isUserLibrarySelected,
    selectedUserLibraryCode,
  } = useOutletContext<AppShellContext>();
  const progressKey = `${isUserLibrarySelected ? `user:${selectedUserLibraryCode ?? ''}` : `builtin:${presetLibraryId}`}:${generation}`;
  const initialProgress = loadOneVsOneProgress(progressKey);
  const [rawDraft, setDraft] = useState(() => createTeamDraft(generation));
  const [rawField, setField] = useState(() =>
    createBattleFieldDraft(generation),
  );
  const [attackerMoves, setAttackerMoves] = useState(() =>
    createCombatantMovesState(),
  );
  const [defenderMoves, setDefenderMoves] = useState(() =>
    createCombatantMovesState(),
  );
  const [isPlannerOpen, setIsPlannerOpen] = useState(false);
  const [defenderPreview, setDefenderPreview] = useState<DefenderPreview>();
  const [plannerActions, setPlannerActions] = useState<BattlePlanAction[]>([]);
  const [fightSequence, setFightSequence] = useState<FightSequence>();
  const activeSequence =
    fightSequence?.progressKey === progressKey ? fightSequence : undefined;
  const [plannerAttackerEdits, setPlannerAttackerEdits] = useState<
    Record<string, PlannerAttackerEdit>
  >({});
  const [plannerAttackerPanelTargetId, setPlannerAttackerPanelTargetId] =
    useState<string>();
  const [selectedImportedSetIds, setSelectedImportedSetIds] = useState<{
    attacker?: string;
    defender?: string;
  }>(() =>
    isUserLibrarySelected ? { defender: initialProgress.defenderId } : {},
  );
  const [selectedPresetIds, setSelectedPresetIds] = useState<{
    attacker?: string;
    defender?: string;
  }>(() =>
    !isUserLibrarySelected ? { defender: initialProgress.defenderId } : {},
  );
  const [activeTrainerName, setActiveTrainerName] = useState<
    string | undefined
  >(initialProgress.trainerName);
  const previousGeneration = useRef(generation);
  const previousPresetLibraryId = useRef(presetLibraryId);
  const restoredProgressKey = useRef<string | undefined>(undefined);
  const [importedSets, setImportedSets] = useState<ImportedPokemonSet[]>(() =>
    loadImportedPokemonSets(),
  );
  const [partyIds, setPartyIds] = useState(loadPartyPokemonSetIds);
  const [deathBoxIds, setDeathBoxIds] = useState(loadDeathBoxPokemonSetIds);
  const [importText, setImportText] = useState('');
  const [importErrors, setImportErrors] = useState<string[]>([]);
  const [exportText, setExportText] = useState('');
  const presetRepository = useMemo(
    () =>
      runtimeConfig.presetApiUrl
        ? createHttpPresetLibraryRepository(runtimeConfig.presetApiUrl)
        : undefined,
    [],
  );
  const userLibrary = useUserPresetLibrary(presetRepository);
  const selectedMovePowers = useMemo(() => {
    if (!isUserLibrarySelected) return undefined;
    if (
      userLibrary.accessCode === selectedUserLibraryCode &&
      userLibrary.snapshot
    ) {
      return userLibrary.movePowers;
    }
    const cached = loadKnownPresetLibraryCaches().find(
      (entry) => entry.accessCode === selectedUserLibraryCode,
    );
    return cached ? (cached.snapshot.movePowers ?? []) : undefined;
  }, [
    isUserLibrarySelected,
    selectedUserLibraryCode,
    userLibrary.accessCode,
    userLibrary.snapshot,
    userLibrary.movePowers,
  ]);
  const moveBasePowers = useMemo(
    () =>
      movePowerMap(
        isUserLibrarySelected
          ? (selectedMovePowers ?? [])
          : presetLibraryId === 'run-and-bun'
            ? RUN_AND_BUN_MOVE_POWERS
            : [],
        generation,
      ),
    [generation, isUserLibrarySelected, presetLibraryId, selectedMovePowers],
  );
  const field = useMemo(
    () => ({ ...rawField, moveBasePowers }),
    [rawField, moveBasePowers],
  );
  const { openLibrary } = userLibrary;
  const libraryBaseStats = isUserLibrarySelected
    ? userLibrary.baseStats
    : undefined;
  // Library base stat overrides are derived per render so they follow the species and library in use.
  const draft = useMemo(
    () => ({
      ...rawDraft,
      attacker: applyLibraryBaseStats(rawDraft.attacker, libraryBaseStats),
      defender: applyLibraryBaseStats(rawDraft.defender, libraryBaseStats),
    }),
    [libraryBaseStats, rawDraft],
  );
  const panelDefender = useMemo(
    () =>
      defenderPreview
        ? applyLibraryBaseStats(defenderPreview.combatant, libraryBaseStats)
        : draft.defender,
    [defenderPreview, draft.defender, libraryBaseStats],
  );
  const panelDefenderMoves = defenderPreview?.moves ?? defenderMoves.slots;
  useEffect(() => {
    if (isUserLibrarySelected && selectedUserLibraryCode) {
      void openLibrary(selectedUserLibraryCode);
    }
  }, [isUserLibrarySelected, openLibrary, selectedUserLibraryCode]);
  const selectableSets = useMemo(
    () =>
      isUserLibrarySelected
        ? userLibrary.presets.filter(
            (preset) => preset.generation === generation,
          )
        : importedSets,
    [generation, importedSets, isUserLibrarySelected, userLibrary.presets],
  );
  useEffect(() => {
    setDraft((current) => setTeamGeneration(current, generation));
    setAttackerMoves((current) =>
      applyCombatantMovesGeneration(current, generation),
    );
    setDefenderMoves((current) =>
      applyCombatantMovesGeneration(current, generation),
    );
    setField((current) => ({
      ...current,
      generation,
    }));
    if (previousGeneration.current !== generation) {
      setSelectedPresetIds({});
      setSelectedImportedSetIds({});
      setActiveTrainerName(undefined);
      previousGeneration.current = generation;
    }
  }, [generation]);

  const availableMoves = useMemo(
    () => buildMoveCatalog(generation, moveBasePowers),
    [generation, moveBasePowers],
  );

  const availableSpecies = useMemo(
    () => buildSpeciesCatalog(generation),
    [generation],
  );

  const presets = useMemo(
    () =>
      isUserLibrarySelected
        ? []
        : getPokemonPresets(presetLibraryId, generation, availableSpecies),
    [availableSpecies, generation, isUserLibrarySelected, presetLibraryId],
  );

  const trainerGroups = useMemo(
    () =>
      isUserLibrarySelected
        ? []
        : getPresetTrainerGroups(presetLibraryId, generation, availableSpecies),
    [availableSpecies, generation, isUserLibrarySelected, presetLibraryId],
  );
  const userTrainerGroups = useMemo(
    () =>
      groupPresetsByTrainer(
        userLibrary.presets.filter(
          (preset) => preset.generation === generation && preset.trainerName,
        ),
      ),
    [generation, userLibrary.presets],
  );
  const activeTrainerGroups = isUserLibrarySelected
    ? userTrainerGroups
    : trainerGroups;
  const activeTrainerIndex = activeTrainerGroups.findIndex(
    (group) => group.trainerName === activeTrainerName,
  );
  const nextTrainerGroup =
    activeTrainerIndex >= 0
      ? activeTrainerGroups[activeTrainerIndex + 1]
      : undefined;
  const nextTrainerPreset = nextTrainerGroup?.presets[0];
  const firstTrainerPreset = activeTrainerGroups[0]?.presets[0];

  const plannerRosters = useMemo(() => {
    const partyIdSet = new Set(partyIds);
    const attackerInitialId =
      selectedImportedSetIds.attacker ?? 'current-attacker';
    const attackerRoster: BattlePlanRosterEntry[] = [
      {
        id: attackerInitialId,
        label: draft.attacker.name || draft.attacker.species,
        source: selectedImportedSetIds.attacker
          ? partyIdSet.has(selectedImportedSetIds.attacker)
            ? 'party'
            : 'box'
          : 'current',
        combatant: draft.attacker,
        moves: attackerMoves.slots,
      },
      ...importedSets
        .filter((set) => set.id !== attackerInitialId)
        .map((set) => ({
          id: set.id,
          label: set.nickname || set.species,
          source: partyIdSet.has(set.id) ? 'party' : 'box',
          combatant: applyLibraryBaseStats(
            applyImportedPokemonSet(draft.attacker, set, availableSpecies),
            libraryBaseStats,
          ),
          moves: set.moves.map((name) =>
            createMoveDraftForGeneration(name, generation),
          ),
        })),
    ];
    const resolvedAttackerRoster = attackerRoster.map((entry) => {
      const edit = plannerAttackerEdits[entry.id];
      if (entry.id === attackerInitialId || !edit) return entry;
      const identityChanged =
        edit.combatant.name !== entry.combatant.name ||
        edit.combatant.species !== entry.combatant.species;
      return {
        ...entry,
        ...edit,
        label: identityChanged
          ? edit.combatant.name || edit.combatant.species
          : entry.label,
      };
    });

    const activeGroup = activeTrainerGroups.find(
      (group) => group.trainerName === activeTrainerName,
    );
    const defenderInitialId = selectedPresetIds.defender ?? 'current-defender';
    const defenderRoster: BattlePlanRosterEntry[] = [
      {
        id: defenderInitialId,
        label: draft.defender.name || draft.defender.species,
        source:
          selectedPresetIds.defender || selectedImportedSetIds.defender
            ? (activeTrainerName ?? 'trainer')
            : 'current',
        combatant: draft.defender,
        moves: defenderMoves.slots,
      },
      ...(activeGroup?.presets ?? [])
        .filter(
          (preset) =>
            preset.id !==
            (selectedPresetIds.defender ?? selectedImportedSetIds.defender),
        )
        .map((preset) => ({
          id: preset.id,
          label: `${preset.species} · ${preset.buildName}`,
          source: activeGroup?.trainerName ?? 'trainer',
          combatant: applyLibraryBaseStats(
            applyImportedPokemonSet(draft.defender, preset, availableSpecies),
            libraryBaseStats,
          ),
          moves: preset.moves.map((name) =>
            createMoveDraftForGeneration(name, generation),
          ),
        })),
    ];

    return {
      attackerRoster: resolvedAttackerRoster,
      defenderRoster,
      attackerInitialId,
      defenderInitialId,
    };
  }, [
    activeTrainerGroups,
    activeTrainerName,
    attackerMoves.slots,
    availableSpecies,
    defenderMoves.slots,
    draft.attacker,
    draft.defender,
    generation,
    importedSets,
    libraryBaseStats,
    partyIds,
    plannerAttackerEdits,
    selectedImportedSetIds.attacker,
    selectedImportedSetIds.defender,
    selectedPresetIds.defender,
  ]);

  const futureDefenderRoster = useMemo(
    () =>
      (nextTrainerGroup?.presets ?? []).map((preset) => ({
        id: preset.id,
        label: `${preset.species} · ${preset.buildName}`,
        source: nextTrainerGroup?.trainerName ?? 'next trainer',
        combatant: applyLibraryBaseStats(
          applyImportedPokemonSet(draft.defender, preset, availableSpecies),
          libraryBaseStats,
        ),
        moves: preset.moves.map((name) =>
          createMoveDraftForGeneration(name, generation),
        ),
      })),
    [
      availableSpecies,
      draft.defender,
      generation,
      libraryBaseStats,
      nextTrainerGroup,
    ],
  );

  const [matchupSettings, setMatchupSettings] = useState(() =>
    loadMatchupSettings(),
  );
  const matchupDefender = useMemo(() => {
    if (defenderPreview) {
      return {
        label: panelDefender.name || panelDefender.species,
        combatant: panelDefender,
        moves: panelDefenderMoves,
      };
    }
    const entry = plannerRosters.defenderRoster[0];
    return {
      label: entry.label,
      combatant: entry.combatant,
      moves: entry.moves,
    };
  }, [
    defenderPreview,
    panelDefender,
    panelDefenderMoves,
    plannerRosters.defenderRoster,
  ]);

  const boxMatchups = useMemo(() => {
    const target = {
      generation,
      defender: matchupDefender.combatant,
      defenderMoves: matchupDefender.moves,
      field,
    };
    const results = new Map<string, BoxMatchup>();
    for (const set of importedSets) {
      const matchup = evaluateBoxMatchup(
        target,
        {
          combatant: applyLibraryBaseStats(
            applyImportedPokemonSet(draft.attacker, set, availableSpecies),
            libraryBaseStats,
          ),
          moves: set.moves.map((name) =>
            createMoveDraftForGeneration(name, generation),
          ),
        },
        matchupSettings,
      );
      if (matchup) results.set(set.id, matchup);
    }
    return results;
  }, [
    availableSpecies,
    draft.attacker,
    field,
    generation,
    importedSets,
    libraryBaseStats,
    matchupDefender,
    matchupSettings,
  ]);

  const plannerAttackerPanelEntry =
    plannerRosters.attackerRoster.find(
      (entry) => entry.id === plannerAttackerPanelTargetId,
    ) ??
    plannerRosters.attackerRoster.find(
      (entry) => entry.id === plannerRosters.attackerInitialId,
    );
  const isEditingOtherPlannerAttacker =
    isPlannerOpen &&
    plannerAttackerPanelEntry?.id !== plannerRosters.attackerInitialId;
  const editedPlannerAttacker = isEditingOtherPlannerAttacker
    ? plannerAttackerPanelEntry
    : undefined;
  const attackerPanelCombatant =
    editedPlannerAttacker?.combatant ?? draft.attacker;
  const attackerPanelMoves = editedPlannerAttacker
    ? editedPlannerAttacker.moves.map((move) =>
        createMoveDraft(move.name, move),
      )
    : attackerMoves.slots;

  const updatePlannerAttackerEdit = (updates: Partial<PlannerAttackerEdit>) => {
    if (!plannerAttackerPanelEntry) return;
    setPlannerAttackerEdits((current) => {
      const existing = current[plannerAttackerPanelEntry.id] ?? {
        combatant: plannerAttackerPanelEntry.combatant,
        moves: plannerAttackerPanelEntry.moves.map((move) =>
          createMoveDraft(move.name, move),
        ),
      };
      return {
        ...current,
        [plannerAttackerPanelEntry.id]: { ...existing, ...updates },
      };
    });
  };

  useEffect(() => {
    setActiveTrainerName((current) =>
      activeTrainerGroups.some((group) => group.trainerName === current)
        ? current
        : activeTrainerGroups[0]?.trainerName,
    );
  }, [activeTrainerGroups]);

  useEffect(() => {
    if (previousPresetLibraryId.current !== presetLibraryId) {
      setSelectedPresetIds({});
      setActiveTrainerName(undefined);
      previousPresetLibraryId.current = presetLibraryId;
    }
  }, [presetLibraryId]);

  useEffect(() => {
    setFightSequence((current) =>
      current && current.progressKey !== progressKey ? undefined : current,
    );
  }, [progressKey]);

  useEffect(() => {
    saveOneVsOneProgress(progressKey, {
      trainerName: activeTrainerName,
      defenderId: isUserLibrarySelected
        ? selectedImportedSetIds.defender
        : selectedPresetIds.defender,
    });
  }, [
    activeTrainerName,
    isUserLibrarySelected,
    progressKey,
    selectedImportedSetIds.defender,
    selectedPresetIds.defender,
  ]);

  const attackerResults = useMemo(
    () =>
      buildBattleCalcBreakdowns({
        generation,
        attacker: draft.attacker,
        defender: draft.defender,
        field,
        moves: attackerMoves.slots,
      }),
    [attackerMoves.slots, draft.attacker, draft.defender, field, generation],
  );

  const defenderResults = useMemo(
    () =>
      buildBattleCalcBreakdowns({
        generation,
        attacker: draft.defender,
        defender: draft.attacker,
        field: {
          ...field,
          attackerSide: field.defenderSide,
          defenderSide: field.attackerSide,
        },
        moves: defenderMoves.slots,
      }),
    [defenderMoves.slots, draft.attacker, draft.defender, field, generation],
  );

  const importSets = () => {
    const result = parsePokemonSets(importText, generation);
    setImportErrors(result.errors);
    if (result.sets.length === 0) return;
    const imported = result.sets.map((set, index) => ({
      ...set,
      id: `${set.id}-${Date.now()}-${index}`,
    }));
    const next = mergeImportedPokemonSets(importedSets, imported);
    for (const role of ['attacker', 'defender'] as const) {
      const id = selectedImportedSetIds[role];
      const previous = importedSets.find((set) => set.id === id);
      const updated = next.find((set) => set.id === id);
      if (previous && updated && previous !== updated) {
        selectImportedSet(role, updated);
      }
    }
    setImportedSets(next);
    saveImportedPokemonSets(next);
    setImportText('');
  };

  const selectImportedSet = (
    role: 'attacker' | 'defender',
    set: ImportedPokemonSet,
  ) => {
    setSelectedImportedSetIds((current) => ({ ...current, [role]: set.id }));
    setSelectedPresetIds((current) => ({ ...current, [role]: undefined }));
    if (role === 'defender' && set.trainerName) {
      setActiveTrainerName(set.trainerName);
    }
    setDraft((current) => ({
      ...current,
      [role]: applyImportedPokemonSet(current[role], set, availableSpecies),
    }));
    const updateMoves = (
      current: ReturnType<typeof createCombatantMovesState>,
    ) => ({
      ...current,
      slots: current.slots.map((slot, index) =>
        setMoveName(
          slot,
          set.moves[index] || '',
          getDefaultMoveHits(set.moves[index] || '', generation),
        ),
      ),
    });
    (role === 'attacker' ? setAttackerMoves : setDefenderMoves)(updateMoves);
  };

  const selectPreset = (
    role: 'attacker' | 'defender',
    preset: PokemonPreset,
  ) => {
    setExportText('');
    setSelectedPresetIds((current) => ({ ...current, [role]: preset.id }));
    setSelectedImportedSetIds((current) => ({ ...current, [role]: undefined }));
    if (role === 'defender' && preset.trainerName) {
      setActiveTrainerName(preset.trainerName);
    }
    setDraft((current) => ({
      ...current,
      [role]: applyImportedPokemonSet(current[role], preset, availableSpecies),
    }));
    const updateMoves = (
      current: ReturnType<typeof createCombatantMovesState>,
    ) => ({
      ...current,
      slots: current.slots.map((slot, index) =>
        setMoveName(
          slot,
          preset.moves[index] || '',
          getDefaultMoveHits(preset.moves[index] || '', generation),
        ),
      ),
    });
    (role === 'attacker' ? setAttackerMoves : setDefenderMoves)(updateMoves);
  };

  const selectDefenderPreview = (
    set: ImportedPokemonSet,
    source: 'imported' | 'preset',
    fromPlan = false,
  ) => {
    setDefenderPreview((current) => {
      if (!current) return current;
      const combatant = fromPlan ? rawDraft.defender : current.combatant;
      const moves = fromPlan ? defenderMoves.slots : current.moves;
      return {
        combatant: applyImportedPokemonSet(combatant, set, availableSpecies),
        moves: moves.map((slot, index) =>
          setMoveName(
            slot,
            set.moves[index] || '',
            getDefaultMoveHits(set.moves[index] || '', generation),
          ),
        ),
        trainerName: set.trainerName ?? current.trainerName,
        importedSetId: source === 'imported' ? set.id : undefined,
        presetId: source === 'preset' ? set.id : undefined,
      };
    });
  };

  const navigateDefenderPreview = (direction: -1 | 1) => {
    const index = activeTrainerGroups.findIndex(
      (group) => group.trainerName === defenderPreview?.trainerName,
    );
    const preset = activeTrainerGroups[index + direction]?.presets[0];
    if (preset) {
      selectDefenderPreview(
        preset,
        isUserLibrarySelected ? 'imported' : 'preset',
      );
    }
  };

  // Restore once the library roster is available; the ref prevents repeat application.
  useEffect(() => {
    if (
      restoredProgressKey.current === progressKey ||
      !initialProgress.defenderId
    ) {
      return;
    }
    const preset = activeTrainerGroups
      .flatMap((group) => group.presets)
      .find((entry) => entry.id === initialProgress.defenderId);
    if (!preset) return;
    restoredProgressKey.current = progressKey;
    if (isUserLibrarySelected) {
      selectImportedSet('defender', preset);
    } else {
      selectPreset('defender', preset);
    }
    // The restore guard makes these callbacks safe to omit from the dependency list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    activeTrainerGroups,
    initialProgress.defenderId,
    isUserLibrarySelected,
    progressKey,
  ]);

  const updateImportedSet = (role: 'attacker' | 'defender') => {
    const setId = selectedImportedSetIds[role];
    if (!setId) return;

    const combatant = draft[role];
    const moves = (role === 'attacker' ? attackerMoves : defenderMoves).slots
      .map((slot) => slot.name.trim())
      .filter(Boolean);
    if (userLibrary.presets.some((preset) => preset.id === setId)) {
      void userLibrary.updatePreset(setId, {
        species: combatant.species,
        nickname:
          combatant.name !== combatant.species ? combatant.name : undefined,
        level: combatant.level,
        gender: combatant.gender,
        ability: combatant.ability,
        item: combatant.item,
        nature: combatant.nature,
        teraType: combatant.teratype,
        evs: combatant.evs,
        ivs: combatant.ivs,
        moves,
      });
      return;
    }
    setImportedSets((current) => {
      const existing = current.find((set) => set.id === setId);
      if (!existing) return current;
      const updated = current.map((set) =>
        set.id === setId
          ? {
              ...set,
              species: combatant.species,
              nickname:
                combatant.name !== combatant.species
                  ? combatant.name
                  : undefined,
              level: combatant.level,
              gender: combatant.gender,
              ability: combatant.ability,
              item: combatant.item,
              nature: combatant.nature,
              teraType: combatant.teratype,
              evs: combatant.evs,
              ivs: combatant.ivs,
              moves,
            }
          : set,
      );
      saveImportedPokemonSets(updated);
      return updated;
    });
  };

  // Pokémon added from a playthrough save automatically; other sets use the update button.
  useEffect(() => {
    const attackerId = selectedImportedSetIds.attacker;
    if (!attackerId?.startsWith('nuzlocke-')) return;
    const combatant = draft.attacker;
    const moves = attackerMoves.slots
      .map((slot) => slot.name.trim())
      .filter(Boolean);
    const fields = {
      species: combatant.species,
      level: combatant.level,
      gender: combatant.gender,
      ability: combatant.ability,
      item: combatant.item,
      nature: combatant.nature,
      teraType: combatant.teratype,
      evs: combatant.evs,
      ivs: combatant.ivs,
      moves,
    };
    const existing = importedSets.find((set) => set.id === attackerId);
    if (!existing) return;
    const unchanged = (Object.keys(fields) as (keyof typeof fields)[]).every(
      (key) => JSON.stringify(existing[key]) === JSON.stringify(fields[key]),
    );
    if (unchanged) return;
    const updated = importedSets.map((set) =>
      set.id === attackerId ? { ...set, ...fields } : set,
    );
    setImportedSets(updated);
    saveImportedPokemonSets(updated);
  }, [
    attackerMoves.slots,
    draft.attacker,
    importedSets,
    selectedImportedSetIds.attacker,
  ]);

  const clearSelectedImportedSet = (role: 'attacker' | 'defender') => {
    setSelectedImportedSetIds((current) => ({
      ...current,
      [role]: undefined,
    }));
  };

  const clearSelectedPreset = (role: 'attacker' | 'defender') => {
    setSelectedPresetIds((current) => ({
      ...current,
      [role]: undefined,
    }));
  };

  const selectPartyAttacker = (set: ImportedPokemonSet) => {
    if (isPlannerOpen) setPlannerAttackerPanelTargetId(set.id);
    const hasAttackerSwitch = plannerActions.some(
      (action) => action.actor === 'attacker' && action.type === 'switch',
    );
    if (isPlannerOpen && hasAttackerSwitch) {
      setPlannerActions((current) =>
        replaceActivePokemonInPlanSegment(
          current,
          'attacker',
          plannerRosters.attackerInitialId,
          set.id,
        ),
      );
      return;
    }
    if (isPlannerOpen) {
      // Without switches the clicked mon becomes the starting mon, so drop per-action pins to the old one.
      setPlannerActions((current) =>
        current.map((action) =>
          action.actor === 'attacker' &&
          action.type === 'move' &&
          action.pokemonId
            ? { ...action, pokemonId: undefined }
            : action,
        ),
      );
    }
    selectImportedSet('attacker', set);
  };

  const saveAttackerItem = (item: string | undefined) => {
    const setId = selectedImportedSetIds.attacker;
    if (!setId || !importedSets.some((set) => set.id === setId)) return;
    const updated = importedSets.map((set) =>
      set.id === setId ? { ...set, item } : set,
    );
    saveImportedPokemonSets(updated);
    setImportedSets(updated);
  };

  const sequencePartySize = activeSequence
    ? new Set([
        ...partyIds,
        ...activeSequence.roster
          .filter((entry) => entry.source === 'party')
          .map((entry) => entry.id),
        activeSequence.selectedLeadId,
      ]).size
    : partyIds.length;

  const addSequencePartyMembers = (additions: readonly string[]) => {
    const nextPartyIds = [...partyIds, ...additions];
    savePartyPokemonSetIds(nextPartyIds);
    setPartyIds(nextPartyIds);
    setFightSequence((current) =>
      current?.progressKey === progressKey
        ? {
            ...current,
            roster: current.roster.map((entry) =>
              nextPartyIds.includes(entry.id)
                ? { ...entry, source: 'party' }
                : entry,
            ),
          }
        : current,
    );
  };

  const navigateFight = (direction: -1 | 1) => {
    const currentIndex = activeTrainerGroups.findIndex(
      (group) => group.trainerName === activeTrainerName,
    );
    const nextGroup = activeTrainerGroups[currentIndex + direction];
    const nextPreset = nextGroup?.presets[0];
    if (!nextPreset) return;
    if (isUserLibrarySelected) {
      selectImportedSet('defender', nextPreset);
    } else {
      selectPreset('defender', nextPreset);
    }
  };

  const deleteImportedSet = (id: string) => {
    setImportedSets((current) => current.filter((set) => set.id !== id));
    removeImportedPokemonSet(id);
  };

  const exportSet = (role: 'attacker' | 'defender') => {
    const text = serializePokemonSet(
      role === 'attacker' ? draft.attacker : panelDefender,
    );
    setExportText(text);
    void navigator.clipboard?.writeText(text);
  };

  if (isUserLibrarySelected && selectedMovePowers === undefined) {
    return (
      <p role="status">
        {userLibrary.status === 'loading'
          ? 'Loading the selected library’s move settings…'
          : (userLibrary.error ??
            'Unable to load the selected library’s move settings.')}
      </p>
    );
  }

  return (
    <section className="one-vs-one-screen">
      {isPlannerOpen ? (
        <BattlePlanner
          key={`${progressKey}-${activeSequence?.previousFights.length ?? 0}`}
          generation={generation}
          attacker={draft.attacker}
          defender={draft.defender}
          field={field}
          availableMoves={availableMoves}
          attackerMoves={attackerMoves.slots}
          defenderMoves={defenderMoves.slots}
          attackerRoster={
            activeSequence?.roster ?? plannerRosters.attackerRoster
          }
          excludedAttackerPokemonIds={deathBoxIds}
          defenderRoster={plannerRosters.defenderRoster}
          futureDefenderRoster={futureDefenderRoster}
          attackerRosterId={
            activeSequence?.selectedLeadId ?? plannerRosters.attackerInitialId
          }
          defenderRosterId={plannerRosters.defenderInitialId}
          actions={plannerActions}
          onActionsChange={setPlannerActions}
          initialPartyState={activeSequence?.partyState}
          lockAttackerLead={Boolean(activeSequence)}
          originalAttackerLeadId={activeSequence?.leadId}
          onStartingAttackerChange={(id) =>
            setFightSequence((current) =>
              current?.progressKey === progressKey
                ? { ...current, selectedLeadId: id }
                : current,
            )
          }
          currentFightName={activeTrainerName}
          nextFightName={
            nextTrainerPreset ? nextTrainerGroup?.trainerName : undefined
          }
          previousFights={activeSequence?.previousFights}
          onContinueFight={({
            healed,
            leadId,
            roster,
            partyState,
            results,
          }) => {
            const next = nextTrainerPreset;
            if (!next) throw new Error('There is no next fight in order.');
            setFightSequence({
              progressKey,
              roster,
              partyState,
              leadId,
              selectedLeadId: leadId,
              healed,
              previousFights: [
                ...(activeSequence?.previousFights ?? []),
                { name: activeTrainerName ?? 'Current fight', results },
              ],
            });
            setPlannerActions([]);
            selectDefenderPreview(
              next,
              isUserLibrarySelected ? 'imported' : 'preset',
              true,
            );
            if (isUserLibrarySelected) selectImportedSet('defender', next);
            else selectPreset('defender', next);
          }}
          onStartNewSequence={() => {
            if (
              !window.confirm(
                'Start a new plan and discard the previous fight snapshots?',
              )
            )
              return;
            setFightSequence(undefined);
            setPlannerActions([]);
            if (firstTrainerPreset) {
              selectDefenderPreview(
                firstTrainerPreset,
                isUserLibrarySelected ? 'imported' : 'preset',
                true,
              );
              if (isUserLibrarySelected) {
                selectImportedSet('defender', firstTrainerPreset);
              } else {
                selectPreset('defender', firstTrainerPreset);
              }
            }
          }}
          onAttackerRosterSelectionChange={setPlannerAttackerPanelTargetId}
          onAddPartyMember={
            activeSequence
              ? (id) => {
                  if (sequencePartySize >= 6) return 'Your party is full.';
                  if (
                    partyIds.includes(id) ||
                    !importedSets.some((set) => set.id === id) ||
                    !activeSequence.roster.some(
                      (entry) => entry.id === id && entry.source === 'box',
                    ) ||
                    id === activeSequence.selectedLeadId
                  ) {
                    return 'That Pokémon is not available to add.';
                  }
                  addSequencePartyMembers([id]);
                  return undefined;
                }
              : undefined
          }
          onAutoPlanPartyChange={(ids) => {
            if (activeSequence) {
              const addableIds = [
                ...new Set(
                  ids.filter(
                    (id) =>
                      importedSets.some((set) => set.id === id) &&
                      !partyIds.includes(id),
                  ),
                ),
              ];
              const additions = addableIds.slice(
                0,
                Math.max(0, 6 - sequencePartySize),
              );
              if (
                additions.length > 0 &&
                !window.confirm(
                  `Add ${additions.length === 1 ? 'this Pokémon' : 'these Pokémon'} to your saved party?`,
                )
              ) {
                return 'The existing party was kept.';
              }
              addSequencePartyMembers(additions);
              return undefined;
            }
            if (ids.some((id) => !importedSets.some((set) => set.id === id))) {
              return {
                warning:
                  'The saved party was not updated because this plan uses a Pokémon not saved in your box.',
              };
            }
            if (
              ids.join('\0') !== partyIds.join('\0') &&
              !window.confirm(
                'Replace your saved party with the Pokémon used in this plan?',
              )
            ) {
              return 'The existing party was kept.';
            }
            savePartyPokemonSetIds(ids);
            setPartyIds([...ids]);
            return undefined;
          }}
          onBack={() => {
            setDefenderPreview(undefined);
            setIsPlannerOpen(false);
          }}
        />
      ) : (
        <>
          {activeSequence && (
            <p role="status" className="text-body-secondary">
              Your previous fight is saved in this plan. Select Plan battle to
              continue with the next fight in order and the carried party.
            </p>
          )}
          <div className="d-flex justify-content-end">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                setDefenderPreview({
                  combatant: rawDraft.defender,
                  moves: defenderMoves.slots,
                  trainerName: activeTrainerName,
                  importedSetId: selectedImportedSetIds.defender,
                  presetId: selectedPresetIds.defender,
                });
                setIsPlannerOpen(true);
              }}
            >
              Plan battle
            </button>
          </div>
          <div className="one-vs-one-results">
            {(['attacker', 'defender'] as const).map((role) => {
              const isAttacker = role === 'attacker';
              const setMoves = isAttacker ? setAttackerMoves : setDefenderMoves;
              const updateMove = (
                slotIndex: number,
                update: (move: MoveDraft) => MoveDraft,
              ) =>
                setMoves((current) => {
                  const existing = current.slots[slotIndex];
                  return existing
                    ? setCombatantMoveSlot(current, slotIndex, update(existing))
                    : current;
                });
              return (
                <BattleResultPanel
                  key={role}
                  title={isAttacker ? 'Attacker damage' : 'Defender damage'}
                  compactRole={role}
                  attacker={draft[role]}
                  defender={draft[isAttacker ? 'defender' : 'attacker']}
                  moves={isAttacker ? attackerMoves.slots : defenderMoves.slots}
                  results={isAttacker ? attackerResults : defenderResults}
                  availableMoves={availableMoves}
                  availableSpecies={availableSpecies}
                  onAttackerChange={(combatant) =>
                    setDraft((current) => ({ ...current, [role]: combatant }))
                  }
                  onDefenderChange={(combatant) =>
                    setDraft((current) => ({
                      ...current,
                      [isAttacker ? 'defender' : 'attacker']: combatant,
                    }))
                  }
                  onMoveNameChange={(slotIndex, moveName) =>
                    updateMove(slotIndex, (move) =>
                      setMoveName(
                        move,
                        moveName,
                        getDefaultMoveHits(moveName, generation),
                      ),
                    )
                  }
                  onMoveCritChange={(slotIndex, isCrit) =>
                    updateMove(slotIndex, (move) => setMoveCrit(move, isCrit))
                  }
                  onMoveHitsChange={(slotIndex, hits) =>
                    updateMove(slotIndex, (move) => setMoveHits(move, hits))
                  }
                />
              );
            })}
          </div>
        </>
      )}

      {!(isPlannerOpen && activeSequence) && (
        <details className="party-manager" open={isPlannerOpen}>
          <summary>Manage party and imported Pokemon</summary>
          {isPlannerOpen && (
            <p className="px-3 pt-3 mb-0 text-body-secondary">
              Click a Pokemon below to replace the active Pokemon in this part
              of the plan.
            </p>
          )}
          <Party
            importedSets={importedSets}
            onDeleteSet={deleteImportedSet}
            onSelectSet={selectPartyAttacker}
            onPartyChange={() => {
              setPartyIds(loadPartyPokemonSetIds());
              setDeathBoxIds(loadDeathBoxPokemonSetIds());
            }}
            selectedPartyIds={partyIds}
            matchups={boxMatchups}
            matchupTargetLabel={matchupDefender.label}
            matchupSettings={matchupSettings}
            onMatchupSettingsChange={(settings) => {
              setMatchupSettings(settings);
              saveMatchupSettings(settings);
            }}
          />
        </details>
      )}

      <div className="one-vs-one-panels">
        <fieldset
          disabled={Boolean(activeSequence)}
          className="border-0 p-0 m-0 min-w-0"
        >
          <legend className="visually-hidden">
            Attacker Pokémon and moves
          </legend>
          <CombatantPanel
            title="Attacker panel"
            description="Edit the attacking combatant before calculating damage."
            combatant={attackerPanelCombatant}
            onChange={(attacker) => {
              if (isEditingOtherPlannerAttacker) {
                updatePlannerAttackerEdit({ combatant: attacker });
                return;
              }
              if (attacker.item !== draft.attacker.item) {
                saveAttackerItem(attacker.item);
              }
              setDraft((current) => ({
                ...current,
                attacker,
              }));
            }}
            generation={generation}
            moves={attackerPanelMoves}
            availableMoves={availableMoves}
            availableSpecies={availableSpecies}
            importedSets={isEditingOtherPlannerAttacker ? [] : selectableSets}
            onImportedSet={
              isEditingOtherPlannerAttacker
                ? undefined
                : (set) => selectImportedSet('attacker', set)
            }
            onImportedSetCleared={
              isEditingOtherPlannerAttacker
                ? undefined
                : () => clearSelectedImportedSet('attacker')
            }
            selectedImportedSetId={
              isEditingOtherPlannerAttacker
                ? undefined
                : selectedImportedSetIds.attacker
            }
            onUpdateImportedSet={
              isEditingOtherPlannerAttacker
                ? undefined
                : () => updateImportedSet('attacker')
            }
            itemAutoSaved={
              !isEditingOtherPlannerAttacker &&
              importedSets.some(
                (set) => set.id === selectedImportedSetIds.attacker,
              )
            }
            presets={isEditingOtherPlannerAttacker ? [] : presets}
            onPreset={
              isEditingOtherPlannerAttacker
                ? undefined
                : (preset) => selectPreset('attacker', preset)
            }
            onPresetCleared={
              isEditingOtherPlannerAttacker
                ? undefined
                : () => clearSelectedPreset('attacker')
            }
            selectedPresetId={
              isEditingOtherPlannerAttacker
                ? undefined
                : selectedPresetIds.attacker
            }
            onMovesChange={(moves) => {
              if (isEditingOtherPlannerAttacker) {
                updatePlannerAttackerEdit({ moves: [...moves] });
                return;
              }
              setAttackerMoves((current) => ({
                ...current,
                slots: moves,
              }));
            }}
          />
        </fieldset>
        <CombatantPanel
          title="Defender panel"
          description={
            defenderPreview
              ? 'Changes here affect matchup comparisons, not the battle plan.'
              : 'Edit the defending combatant before calculating damage.'
          }
          combatant={panelDefender}
          onChange={(defender) => {
            if (defenderPreview) {
              const matchingGroup = activeTrainerGroups.find((group) =>
                group.presets.some(
                  (preset) => preset.species === defender.species,
                ),
              );
              setDefenderPreview((current) =>
                current
                  ? {
                      ...current,
                      combatant: defender,
                      trainerName:
                        matchingGroup?.trainerName ?? current.trainerName,
                    }
                  : current,
              );
              return;
            }
            setDraft((current) => ({
              ...current,
              defender,
            }));
            const matchingGroup = activeTrainerGroups.find((group) =>
              group.presets.some(
                (preset) => preset.species === defender.species,
              ),
            );
            if (matchingGroup) {
              setActiveTrainerName(matchingGroup.trainerName);
            }
          }}
          generation={generation}
          moves={panelDefenderMoves}
          availableMoves={availableMoves}
          availableSpecies={availableSpecies}
          importedSets={selectableSets}
          onImportedSet={(set) =>
            defenderPreview
              ? selectDefenderPreview(set, 'imported')
              : selectImportedSet('defender', set)
          }
          onImportedSetCleared={() => {
            if (defenderPreview) {
              setDefenderPreview((current) =>
                current ? { ...current, importedSetId: undefined } : current,
              );
            } else clearSelectedImportedSet('defender');
          }}
          selectedImportedSetId={
            defenderPreview
              ? defenderPreview.importedSetId
              : selectedImportedSetIds.defender
          }
          onUpdateImportedSet={
            defenderPreview ? undefined : () => updateImportedSet('defender')
          }
          presets={presets}
          onPreset={(preset) =>
            defenderPreview
              ? selectDefenderPreview(preset, 'preset')
              : selectPreset('defender', preset)
          }
          onPresetCleared={() => {
            if (defenderPreview) {
              setDefenderPreview((current) =>
                current ? { ...current, presetId: undefined } : current,
              );
            } else clearSelectedPreset('defender');
          }}
          selectedPresetId={
            defenderPreview
              ? defenderPreview.presetId
              : selectedPresetIds.defender
          }
          onMovesChange={(moves) => {
            if (defenderPreview) {
              setDefenderPreview((current) =>
                current ? { ...current, moves: [...moves] } : current,
              );
            } else {
              setDefenderMoves((current) => ({ ...current, slots: moves }));
            }
          }}
          presetRoster={
            <DefenderPresetRoster
              groups={activeTrainerGroups}
              availableSpecies={availableSpecies}
              activeTrainerName={
                defenderPreview
                  ? defenderPreview.trainerName
                  : activeTrainerName
              }
              selectedPresetId={
                isUserLibrarySelected
                  ? defenderPreview
                    ? defenderPreview.importedSetId
                    : selectedImportedSetIds.defender
                  : defenderPreview
                    ? defenderPreview.presetId
                    : selectedPresetIds.defender
              }
              onSelect={(presetId) => {
                if (isUserLibrarySelected) {
                  const preset = userLibrary.presets.find(
                    (entry) => entry.id === presetId,
                  );
                  if (preset) {
                    if (defenderPreview)
                      selectDefenderPreview(preset, 'imported');
                    else selectImportedSet('defender', preset);
                  }
                } else {
                  const preset = presets.find((entry) => entry.id === presetId);
                  if (preset) {
                    if (defenderPreview)
                      selectDefenderPreview(preset, 'preset');
                    else selectPreset('defender', preset);
                  }
                }
              }}
              onPreviousFight={() =>
                defenderPreview
                  ? navigateDefenderPreview(-1)
                  : navigateFight(-1)
              }
              onNextFight={() =>
                defenderPreview ? navigateDefenderPreview(1) : navigateFight(1)
              }
            />
          }
        />

        <div className="d-flex gap-3 flex-column">
          <BattleFieldControls field={rawField} onChange={setField} />
          <PokemonSetTools
            importText={importText}
            onImportTextChange={setImportText}
            onImport={importSets}
            importErrors={importErrors}
            exportText={exportText}
            onExport={exportSet}
            exportDisabledRoles={[
              ...(selectedPresetIds.attacker ? (['attacker'] as const) : []),
              ...((
                defenderPreview
                  ? defenderPreview.presetId
                  : selectedPresetIds.defender
              )
                ? (['defender'] as const)
                : []),
            ]}
          />
          {presetRepository && (
            <Link
              className="btn btn-outline-primary align-self-start"
              to="/presets"
            >
              Manage user presets
            </Link>
          )}
        </div>
      </div>
    </section>
  );
}
