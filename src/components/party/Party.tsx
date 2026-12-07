import { useEffect, useMemo, useState } from 'react';
import type { DragEvent } from 'react';
import Modal from 'react-bootstrap/Modal';
import type { SpeciesOption } from '../combatant/species/speciesOptions';
import { buildSpeciesCatalog } from '../combatant/species/speciesCatalog';
import TypeBadges from '../combatant/shared/TypeBadges';
import PokemonSprite from '../shared/PokemonSprite';
import type { ImportedPokemonSet } from '../../import/pokemonSet';
import {
  loadDeathBoxPokemonSetIds,
  loadPartyPokemonSetIds,
  saveDeathBoxPokemonSetIds,
  savePartyPokemonSetIds,
} from '../../import/pokemonSetStorage';
import './Party.scss';
import {
  describeMatchupBadges,
  type BoxMatchup,
  type MatchupSettings,
  type SpeedRelation,
} from 'adapters/boxMatchup';

const PARTY_LIMIT = 6;

type PartyProps = {
  importedSets: ImportedPokemonSet[];
  onDeleteSet: (id: string) => void;
  onSelectSet: (set: ImportedPokemonSet) => void;
  onPartyChange?: () => void;
  selectedPartyIds?: readonly string[];
  matchups?: ReadonlyMap<string, BoxMatchup>;
  matchupTargetLabel?: string;
  matchupSettings?: MatchupSettings;
  onMatchupSettingsChange?: (settings: MatchupSettings) => void;
};

const SPEED_LABEL: Record<SpeedRelation, string> = {
  faster: 'Faster',
  tie: 'Speed tie',
  slower: 'Slower',
};

function matchupHighlight(matchup: BoxMatchup): string {
  if (matchup.speed === 'slower' && matchup.survivesHits === 0) return 'danger';
  if (matchup.hitsToKo === 1) {
    return matchup.speed === 'faster' ? 'ohko-fast' : 'ohko';
  }
  if (matchup.hitsToKo === 2) {
    return matchup.speed === 'faster' ? 'two-hko-fast' : 'two-hko';
  }
  return '';
}

const HIGHLIGHT_LABEL: Record<string, string> = {
  danger: 'Opponent is faster and can KO in one hit',
  'ohko-fast': 'OHKO and faster',
  ohko: 'OHKO without outspeeding',
  'two-hko-fast': '2HKO and faster',
  'two-hko': '2HKO without outspeeding',
};

function matchupTitle(matchup: BoxMatchup, target?: string): string {
  const parts = [
    `${SPEED_LABEL[matchup.speed]} vs ${target ?? 'target'} (${matchup.candidateSpeed} vs ${matchup.targetSpeed})`,
  ];
  if (matchup.bestMove && matchup.hitsToKo !== undefined) {
    parts.push(`Best move: ${matchup.bestMove} (${matchup.hitsToKo}HKO)`);
  }
  if (matchup.threatMove && matchup.survivesHits !== undefined) {
    parts.push(
      `Strongest incoming: ${matchup.threatMove} (survives ${matchup.survivesHits})`,
    );
  }
  return parts.join('\n');
}

function displayName(set: ImportedPokemonSet): string {
  return set.nickname || set.species;
}

export default function Party({
  importedSets,
  onDeleteSet,
  onSelectSet,
  onPartyChange,
  selectedPartyIds,
  matchups,
  matchupTargetLabel,
  matchupSettings,
  onMatchupSettingsChange,
}: PartyProps) {
  const [partyIds, setPartyIds] = useState<string[]>(() =>
    loadPartyPokemonSetIds(),
  );
  const [deathBoxIds, setDeathBoxIds] = useState<string[]>(() =>
    loadDeathBoxPokemonSetIds(),
  );
  const [draggedSetId, setDraggedSetId] = useState<string>();
  const [draggedFromParty, setDraggedFromParty] = useState(false);
  const [dragTargetId, setDragTargetId] = useState<string>();
  const [matchupSettingsOpen, setMatchupSettingsOpen] = useState(false);
  useEffect(() => {
    if (selectedPartyIds) setPartyIds([...selectedPartyIds]);
  }, [selectedPartyIds]);
  const species = useMemo<SpeciesOption[]>(() => buildSpeciesCatalog(9), []);
  const typesBySpecies = useMemo(
    () => new Map(species.map((option) => [option.name, option.types])),
    [species],
  );

  useEffect(() => {
    const validIds = partyIds.filter((id) =>
      importedSets.some((set) => set.id === id),
    );
    if (validIds.length !== partyIds.length) {
      setPartyIds(validIds);
      savePartyPokemonSetIds(validIds);
    }
  }, [importedSets, partyIds]);

  useEffect(() => {
    const validIds = deathBoxIds.filter((id) =>
      importedSets.some((set) => set.id === id),
    );
    if (validIds.length !== deathBoxIds.length) {
      setDeathBoxIds(validIds);
      saveDeathBoxPokemonSetIds(validIds);
    }
  }, [deathBoxIds, importedSets]);

  useEffect(() => {
    const next = partyIds.filter((id) => !deathBoxIds.includes(id));
    if (next.length !== partyIds.length) {
      setPartyIds(next);
      savePartyPokemonSetIds(next);
    }
  }, [deathBoxIds, partyIds]);

  const partySets = partyIds
    .map((id) => importedSets.find((set) => set.id === id))
    .filter((set): set is ImportedPokemonSet => Boolean(set));
  const boxSets = importedSets.filter((set) => !deathBoxIds.includes(set.id));
  const deathBoxSets = importedSets.filter((set) => deathBoxIds.includes(set.id));

  const toggleParty = (id: string) => {
    const next = partyIds.includes(id)
      ? partyIds.filter((partyId) => partyId !== id)
      : partyIds.length < PARTY_LIMIT
        ? [...partyIds, id]
        : partyIds;
    setPartyIds(next);
    savePartyPokemonSetIds(next);
    onPartyChange?.();
  };

  const toggleDeathBox = (id: string) => {
    const next = deathBoxIds.includes(id)
      ? deathBoxIds.filter((deathBoxId) => deathBoxId !== id)
      : [...deathBoxIds, id];
    setDeathBoxIds(next);
    saveDeathBoxPokemonSetIds(next);
    if (!deathBoxIds.includes(id) && partyIds.includes(id)) {
      const nextParty = partyIds.filter((partyId) => partyId !== id);
      setPartyIds(nextParty);
      savePartyPokemonSetIds(nextParty);
    }
    onPartyChange?.();
  };

  const deleteSet = (id: string) => {
    const next = partyIds.filter((partyId) => partyId !== id);
    setPartyIds(next);
    savePartyPokemonSetIds(next);
    const nextDeathBox = deathBoxIds.filter((deathBoxId) => deathBoxId !== id);
    setDeathBoxIds(nextDeathBox);
    saveDeathBoxPokemonSetIds(nextDeathBox);
    onPartyChange?.();
    onDeleteSet(id);
  };

  const startDrag = (event: DragEvent, id: string, fromParty: boolean) => {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', id);
    setDraggedSetId(id);
    setDraggedFromParty(fromParty);
  };

  const finishDrag = () => {
    setDraggedSetId(undefined);
    setDraggedFromParty(false);
    setDragTargetId(undefined);
  };

  const movePartyMember = (id: string, targetIndex: number) => {
    const fromIndex = partyIds.indexOf(id);
    if (fromIndex === -1) return;
    const toIndex = Math.max(0, Math.min(targetIndex, partyIds.length - 1));
    if (fromIndex === toIndex) return;
    const next = [...partyIds];
    next.splice(fromIndex, 1);
    next.splice(toIndex, 0, id);
    setPartyIds(next);
    savePartyPokemonSetIds(next);
    onPartyChange?.();
  };

  const addDraggedSetToParty = () => {
    if (!draggedSetId || draggedFromParty) return;
    if (partyIds.includes(draggedSetId) || partyIds.length >= PARTY_LIMIT) return;
    const next = [...partyIds, draggedSetId];
    setPartyIds(next);
    savePartyPokemonSetIds(next);
    onPartyChange?.();
  };

  const removeDraggedSetFromParty = () => {
    if (!draggedSetId || !draggedFromParty) return;
    const next = partyIds.filter((id) => id !== draggedSetId);
    setPartyIds(next);
    savePartyPokemonSetIds(next);
    onPartyChange?.();
  };

  return (
    <section className="party-screen" aria-labelledby="party-title">

      <section className="party-roster" aria-labelledby="party-roster-title">
        <div className="party-section-heading">
          <h3 id="party-roster-title">Your party</h3>
          <span>{partySets.length === PARTY_LIMIT ? 'Party full' : `${PARTY_LIMIT - partySets.length} slots open`}</span>
        </div>
        <p className="party-reorder-hint">Drag to reorder, or use the arrows.</p>
        <div
          className={`party-slots${draggedSetId ? (draggedFromParty ? ' is-reordering' : ' is-dragging-in') : ''}`}
        >
          {Array.from({ length: PARTY_LIMIT }, (_, index) => {
            const set = partySets[index];
            return set ? (
              <div
                key={set.id}
                className={`party-slot filled${dragTargetId === set.id ? ' is-drop-target' : ''}`}
                draggable
                onDragStart={(event) => startDrag(event, set.id, true)}
                onDragEnd={finishDrag}
                onDragOver={(event) => {
                  if (
                    draggedSetId &&
                    draggedFromParty &&
                    draggedSetId !== set.id
                  ) {
                    event.preventDefault();
                    setDragTargetId(set.id);
                  }
                }}
                onDragLeave={(event) => {
                  if (
                    event.relatedTarget instanceof Node &&
                    event.currentTarget.contains(event.relatedTarget)
                  ) return;
                  setDragTargetId((target) =>
                    target === set.id ? undefined : target,
                  );
                }}
                onDrop={(event) => {
                  if (!draggedSetId || !draggedFromParty) return;
                  event.preventDefault();
                  movePartyMember(draggedSetId, index);
                  finishDrag();
                }}
              >
                <button type="button" className="party-slot-select" onClick={() => onSelectSet(set)} aria-label={`Load ${displayName(set)} into attacker`}>
                  <PokemonSprite name={set.species} alt="" />
                  <span>{displayName(set)}</span>
                </button>
                <button type="button" className="party-slot-remove" onClick={() => toggleParty(set.id)} aria-label={`Remove ${displayName(set)} from party`} title={`Remove ${displayName(set)} from party`}>
                  x
                </button>
                <div className="party-slot-order">
                  <button
                    type="button"
                    onClick={() => movePartyMember(set.id, index - 1)}
                    disabled={index === 0}
                    aria-label={`Move ${displayName(set)} earlier in party`}
                  >
                    ←
                  </button>
                  <button
                    type="button"
                    onClick={() => movePartyMember(set.id, index + 1)}
                    disabled={index === partySets.length - 1}
                    aria-label={`Move ${displayName(set)} later in party`}
                  >
                    →
                  </button>
                </div>
              </div>
            ) : (
              <div
                key={`empty-${index}`}
                className="party-slot empty"
                aria-label={`Empty party slot ${index + 1}`}
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => {
                  event.preventDefault();
                  if (draggedFromParty && draggedSetId) {
                    movePartyMember(draggedSetId, partyIds.length - 1);
                  } else {
                    addDraggedSetToParty();
                  }
                  finishDrag();
                }}
              >
                <span>+</span>
              </div>
            );
          })}
        </div>
      </section>

      <section className="party-box" aria-labelledby="party-box-title">
        <div className="party-section-heading">
          <h3 id="party-box-title">Pokemon box</h3>
          <div className="d-flex align-items-center gap-2">
            <span>{boxSets.length} available</span>
            {matchups && matchupSettings && onMatchupSettingsChange && (
              <button
                type="button"
                className="btn btn-sm btn-outline-secondary"
                aria-label="Matchup badge settings"
                title="Matchup badge settings"
                onClick={() => setMatchupSettingsOpen(true)}
              >
                <span aria-hidden="true">⚙</span>
              </button>
            )}
          </div>
        </div>
        {matchups && (
          <p className="party-speed-context">
            Matchups vs {matchupTargetLabel ?? 'current defender'}: green border = OHKO; blue border = 2HKO; matching fill = also outspeeds; red = opponent can OHKO and outspeeds.
          </p>
        )}
        {matchups && matchupSettings && onMatchupSettingsChange && (
          <Modal
            show={matchupSettingsOpen}
            onHide={() => setMatchupSettingsOpen(false)}
            aria-labelledby="box-matchup-settings-title"
            animation={false}
          >
            <Modal.Header closeButton>
              <Modal.Title id="box-matchup-settings-title">
                Matchups vs {matchupTargetLabel ?? 'current defender'}
              </Modal.Title>
            </Modal.Header>
            <Modal.Body>
              <p>
                Speed compares battle stats before move priority. KO highlights
                use guaranteed damage; red means the opponent can KO with a
                high damage roll.
              </p>
              <div className="d-flex flex-wrap gap-2">
                {(
                  [
                    ['surviveHits', 'Lives badge threshold'],
                  ] as const
                ).map(([key, label]) => (
                  <label key={key} className="d-flex align-items-center gap-1">
                    <span>{label}</span>
                    <input
                      type="number"
                      className="form-control form-control-sm"
                      style={{ width: '4rem' }}
                      min={1}
                      max={10}
                      value={matchupSettings[key]}
                      onChange={(event) => {
                        const value = Math.min(10, Math.max(1, Math.floor(Number(event.target.value)) || 1));
                        onMatchupSettingsChange({ ...matchupSettings, [key]: value });
                      }}
                    />
                  </label>
                ))}
              </div>
            </Modal.Body>
          </Modal>
        )}
        {boxSets.length === 0 ? (
          <p className="party-empty">
            {importedSets.length === 0
              ? 'Import Pokemon sets from the One vs One calculator to see them here.'
              : 'No Pokemon are available here. Restore one from the Death box to use it again.'}
          </p>
        ) : (
          <div
            className="party-grid"
            onDragOver={(event) => {
              if (draggedFromParty) event.preventDefault();
            }}
            onDrop={(event) => {
              event.preventDefault();
              removeDraggedSetFromParty();
              finishDrag();
            }}
          >
            {boxSets.map((set) => {
              const isSelected = partyIds.includes(set.id);
              const types = typesBySpecies.get(set.species) ?? [];
              const matchup = matchups?.get(set.id);
              const highlight = matchup ? matchupHighlight(matchup) : '';
              const badges =
                matchup && matchupSettings
                  ? describeMatchupBadges(matchup, matchupSettings)
                  : [];
              return (
                <article
                  key={set.id}
                  className={`party-card${highlight ? ` matchup-${highlight}` : ''}`}
                  title={matchup ? matchupTitle(matchup, matchupTargetLabel) : undefined}
                  draggable
                  role="button"
                  tabIndex={0}
                  aria-label={`Load ${displayName(set)} into attacker${
                    matchups
                      ? matchup
                        ? `; ${SPEED_LABEL[matchup.speed]} vs ${matchupTargetLabel ?? 'current defender'}${highlight ? `; ${HIGHLIGHT_LABEL[highlight]}` : ''}`
                        : '; Speed unavailable'
                      : ''
                  }`}
                  onClick={(event) => {
                    if ((event.target as HTMLElement).closest('button')) return;
                    onSelectSet(set);
                  }}
                  onKeyDown={(event) => {
                    if (event.target !== event.currentTarget) return;
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      onSelectSet(set);
                    }
                  }}
                  onDragStart={(event) => startDrag(event, set.id, isSelected)}
                  onDragEnd={finishDrag}
                >
                  <div className="party-card-content">
                    <div className="party-card-actions">
                      {!isSelected && (
                        <button type="button" className="party-card-party-toggle" onClick={() => toggleParty(set.id)} disabled={partyIds.length >= PARTY_LIMIT} aria-label={`Add ${displayName(set)} to party`} title={`Add ${displayName(set)} to party`}>
                          +
                        </button>
                      )}
                      <button
                        type="button"
                        className="party-card-death-box"
                        onClick={() => toggleDeathBox(set.id)}
                        aria-label={`Move ${displayName(set)} to death box`}
                        title={`Move ${displayName(set)} to death box`}
                      >
                        Fainted
                      </button>
                    </div>
                    <button type="button" className="party-card-select" onClick={() => onSelectSet(set)}>
                      <PokemonSprite name={set.species} alt="" />
                    </button>
                    <button type="button" className="party-card-delete" onClick={() => deleteSet(set.id)} aria-label={`Delete ${displayName(set)}`} title={`Delete ${displayName(set)}`}>
                      x
                    </button>
                    <div className="d-flex flex-column align-items-center">
                      <strong>{displayName(set)}</strong>
                      <span className="small text-body-secondary">{set.item || 'No item'}</span>
                      <div className="party-card-meta">
                        <span>{set.nickname ? set.species : `Lv. ${set.level}`}</span>
                        <span className="party-card-types">
                          <TypeBadges types={types} />
                        </span>
                      </div>
                      {badges.length > 0 && (
                        <div className="d-flex flex-wrap justify-content-center gap-1 mt-1">
                          {badges.map((badge, index) => (
                            <span
                              key={`${set.id}-${badge}-${index}`}
                              className="badge text-bg-secondary"
                            >
                              {badge}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
      <section className="party-box party-death-box" aria-labelledby="party-death-box-title">
        <div className="party-section-heading">
          <h3 id="party-death-box-title">Death box</h3>
          <span>{deathBoxSets.length} fainted</span>
        </div>
        {deathBoxSets.length === 0 ? (
          <p className="party-empty">Move fainted Pokemon here to exclude them from auto plan.</p>
        ) : (
          <div className="party-grid">
            {deathBoxSets.map((set) => (
              <article key={set.id} className="party-card party-card-dead">
                <div className="party-card-content">
                  <button
                    type="button"
                    className="party-card-select"
                    onClick={() => onSelectSet(set)}
                    aria-label={`Load ${displayName(set)} into attacker`}
                  >
                    <PokemonSprite name={set.species} alt="" />
                  </button>
                  <button
                    type="button"
                    className="party-card-delete"
                    onClick={() => deleteSet(set.id)}
                    aria-label={`Delete ${displayName(set)}`}
                    title={`Delete ${displayName(set)}`}
                  >
                    x
                  </button>
                  <div className="d-flex flex-column align-items-center">
                    <strong>{displayName(set)}</strong>
                    <span className="small text-body-secondary">
                      {set.item || 'No item'}
                    </span>
                    <div className="party-card-meta">
                      <span>
                        {set.nickname ? set.species : `Lv. ${set.level}`}
                      </span>
                      <span className="party-card-types">
                        <TypeBadges
                          types={typesBySpecies.get(set.species) ?? []}
                        />
                      </span>
                    </div>
                    <button
                      type="button"
                      className="party-card-restore"
                      onClick={() => toggleDeathBox(set.id)}
                      aria-label={`Restore ${displayName(set)} from death box`}
                    >
                      Restore to Pokemon box
                    </button>
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>
    </section>
  );
}