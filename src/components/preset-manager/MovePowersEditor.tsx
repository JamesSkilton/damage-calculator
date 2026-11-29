import { useState } from 'react';
import type { BattleGeneration } from 'domain/index';
import {
  MAX_MOVE_POWER,
  movePowerKey,
  validateMovePowerEntries,
  type MovePowerOverride,
} from '../../presets/movePowers';
import type { UserPresetLibraryState } from '../../presets/remote/useUserPresetLibrary';
import SearchableMovePicker from '../combatant/moves/SearchableMovePicker';
import type { MoveOption } from '../combatant/moves/moveOptions';

type Props = {
  library: UserPresetLibraryState;
  generation: BattleGeneration;
  availableMoves: MoveOption[];
  onMessage: (message: string | undefined) => void;
};

export default function MovePowersEditor({
  library,
  generation,
  availableMoves,
  onMessage,
}: Props) {
  const [move, setMove] = useState('');
  const [power, setPower] = useState('');
  const [error, setError] = useState<string>();
  const entries = library.movePowers ?? [];
  const overrides = entries
    .filter((entry) => entry.generation === generation)
    .sort((a, b) => a.move.localeCompare(b.move));
  const options = availableMoves.filter(
    (option) => option.category !== 'Status',
  );

  const selectMove = (name: string) => {
    setMove(name);
    setError(undefined);
    const current = entries.find(
      (entry) =>
        movePowerKey(entry.generation, entry.move) ===
        movePowerKey(generation, name),
    );
    const defaultMove = options.find((option) => option.name === name);
    setPower(String(current?.basePower ?? defaultMove?.basePower ?? ''));
  };

  const save = async () => {
    const candidate = {
      generation,
      move,
      basePower: power.trim() ? Number(power) : NaN,
    };
    const { entries: valid, messages } = validateMovePowerEntries([candidate]);
    if (messages.length) {
      setError(messages.join(' '));
      return;
    }
    const key = movePowerKey(generation, move);
    const next = [
      ...entries.filter(
        (entry) => movePowerKey(entry.generation, entry.move) !== key,
      ),
      ...valid,
    ];
    if (await library.saveMovePowers(next)) {
      setMove('');
      setPower('');
      setError(undefined);
      onMessage(`Saved base power for ${valid[0].move}.`);
    }
  };

  const remove = async (target: MovePowerOverride) => {
    const key = movePowerKey(target.generation, target.move);
    if (
      await library.saveMovePowers(
        entries.filter(
          (entry) => movePowerKey(entry.generation, entry.move) !== key,
        ),
      )
    ) {
      onMessage(`Reset ${target.move} to its default base power.`);
    }
  };

  return (
    <div className="d-flex flex-column gap-3">
      <p className="small text-body-secondary mb-0">
        Overrides apply to this library in Gen {generation}. Moves with variable
        or fixed-damage mechanics may calculate damage differently from their
        listed base power.
      </p>
      {overrides.length === 0 ? (
        <p className="mb-0 text-body-secondary">
          No move power overrides in Gen {generation}.
        </p>
      ) : (
        <div className="table-responsive">
          <table className="table table-sm align-middle mb-0">
            <thead>
              <tr>
                <th scope="col">Move</th>
                <th scope="col">Base power</th>
                {library.canEdit && <th scope="col" />}
              </tr>
            </thead>
            <tbody>
              {overrides.map((entry) => (
                <tr key={movePowerKey(entry.generation, entry.move)}>
                  <th scope="row">{entry.move}</th>
                  <td>{entry.basePower}</td>
                  {library.canEdit && (
                    <td className="text-end text-nowrap">
                      <button
                        type="button"
                        className="btn btn-sm btn-outline-primary me-2"
                        onClick={() => selectMove(entry.move)}
                        aria-label={`Edit ${entry.move} base power`}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-outline-danger"
                        disabled={library.busy}
                        onClick={() => void remove(entry)}
                        aria-label={`Reset ${entry.move} base power`}
                      >
                        Reset
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {library.canEdit && (
        <section
          className="border rounded p-3"
          aria-labelledby="move-power-form-title"
        >
          <h4 id="move-power-form-title" className="h6">
            Add or edit a move
          </h4>
          <div className="d-flex flex-wrap gap-2 align-items-end">
            <div>
              <span className="d-block small">Move</span>
              <SearchableMovePicker
                value={move}
                options={options}
                onSelect={selectMove}
                ariaLabel="Move power move"
              />
            </div>
            <label className="form-label mb-0">
              <span className="d-block small">Base power</span>
              <input
                className="form-control form-control-sm"
                type="number"
                min={1}
                max={MAX_MOVE_POWER}
                value={power}
                onChange={(event) => setPower(event.target.value)}
              />
            </label>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={library.busy || !move}
              onClick={() => void save()}
            >
              Save
            </button>
          </div>
          {error && (
            <p className="small text-danger mt-2 mb-0" role="alert">
              {error}
            </p>
          )}
        </section>
      )}
    </div>
  );
}
