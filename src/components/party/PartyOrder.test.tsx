// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyStats, type ImportedPokemonSet } from '../../import/pokemonSet';
import {
  loadDeathBoxPokemonSetIds,
  loadPartyPokemonSetIds,
  savePartyPokemonSetIds,
} from '../../import/pokemonSetStorage';
import Party from './Party';

const sets: ImportedPokemonSet[] = ['Pikachu', 'Eevee', 'Mew', 'Squirtle'].map(
  (species) => ({
    id: species,
    species,
    generation: 9,
    level: 50,
    nature: 'Serious',
    evs: emptyStats(0),
    ivs: emptyStats(31),
    moves: [],
  }),
);

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
});

function renderParty(onPartyChange = vi.fn()) {
  return render(
    <Party
      importedSets={sets}
      onDeleteSet={() => {}}
      onSelectSet={() => {}}
      onPartyChange={onPartyChange}
    />,
  );
}

function party() {
  return within(screen.getByRole('region', { name: 'Your party' }));
}

function slot(name: string) {
  const element = party()
    .getByRole('button', { name: `Load ${name} into attacker` })
    .closest('.party-slot');
  if (!element) throw new Error(`Missing party slot for ${name}`);
  return element;
}

function dragTo(source: Element, target: Element) {
  const dataTransfer = { setData: vi.fn(), effectAllowed: 'all' };
  fireEvent.dragStart(source, { dataTransfer });
  fireEvent.dragOver(target, { dataTransfer });
  fireEvent.drop(target, { dataTransfer });
  fireEvent.dragEnd(source, { dataTransfer });
  return dataTransfer;
}

function displayedOrder() {
  return party()
    .getAllByRole('button', { name: /^Load .+ into attacker$/ })
    .map((button) => button.getAttribute('aria-label'));
}

describe('party ordering', () => {
  it('moves party members between occupied slots and persists the new order', () => {
    savePartyPokemonSetIds(['Pikachu', 'Eevee', 'Mew']);
    const onPartyChange = vi.fn();
    const { unmount } = renderParty(onPartyChange);

    const dataTransfer = dragTo(slot('Mew'), slot('Pikachu'));
    expect(dataTransfer.setData).toHaveBeenCalledWith('text/plain', 'Mew');
    expect(loadPartyPokemonSetIds()).toEqual(['Mew', 'Pikachu', 'Eevee']);
    expect(displayedOrder()).toEqual([
      'Load Mew into attacker',
      'Load Pikachu into attacker',
      'Load Eevee into attacker',
    ]);
    dragTo(slot('Mew'), slot('Eevee'));
    expect(loadPartyPokemonSetIds()).toEqual(['Pikachu', 'Eevee', 'Mew']);
    dragTo(slot('Mew'), slot('Mew'));
    expect(onPartyChange).toHaveBeenCalledTimes(2);

    unmount();
    renderParty();
    expect(displayedOrder()).toEqual([
      'Load Pikachu into attacker',
      'Load Eevee into attacker',
      'Load Mew into attacker',
    ]);
  });

  it('moves a member to the end by dropping on an empty slot and supports arrows', () => {
    savePartyPokemonSetIds(['Pikachu', 'Eevee', 'Mew']);
    renderParty();

    dragTo(slot('Pikachu'), party().getByLabelText('Empty party slot 4'));
    expect(loadPartyPokemonSetIds()).toEqual(['Eevee', 'Mew', 'Pikachu']);
    fireEvent.click(
      party().getByRole('button', { name: 'Move Pikachu earlier in party' }),
    );
    expect(loadPartyPokemonSetIds()).toEqual(['Eevee', 'Pikachu', 'Mew']);
    expect(
      party().getByRole('button', { name: 'Move Eevee earlier in party' }),
    ).toBeDisabled();
    expect(
      party().getByRole('button', { name: 'Move Mew later in party' }),
    ).toBeDisabled();
  });

  it('still adds from the box and removes to the box by dragging', () => {
    savePartyPokemonSetIds(['Pikachu', 'Eevee']);
    renderParty();
    const box = screen.getByRole('region', { name: 'Pokemon box' });
    const squirtle = within(box).getByRole('button', {
      name: 'Load Squirtle into attacker',
    });

    dragTo(squirtle, party().getByLabelText('Empty party slot 3'));
    expect(loadPartyPokemonSetIds()).toEqual(['Pikachu', 'Eevee', 'Squirtle']);
    const boxGrid = box.querySelector('.party-grid');
    if (!boxGrid) throw new Error('Missing box grid');
    dragTo(slot('Eevee'), boxGrid);
    expect(loadPartyPokemonSetIds()).toEqual(['Pikachu', 'Squirtle']);
  });

  it('moves fainted Pokemon into the death box and restores them to the box', () => {
    savePartyPokemonSetIds(['Pikachu', 'Eevee']);
    const onPartyChange = vi.fn();
    renderParty(onPartyChange);

    fireEvent.click(
      screen.getByRole('button', { name: 'Move Eevee to death box' }),
    );
    expect(loadDeathBoxPokemonSetIds()).toEqual(['Eevee']);
    expect(loadPartyPokemonSetIds()).toEqual(['Pikachu']);
    expect(
      screen.queryByRole('button', { name: 'Move Eevee to death box' }),
    ).not.toBeInTheDocument();
    const deathBox = screen.getByRole('region', { name: 'Death box' });
    expect(
      within(deathBox).getByRole('button', {
        name: 'Load Eevee into attacker',
      }),
    ).toBeInTheDocument();

    fireEvent.click(
      within(deathBox).getByRole('button', {
        name: 'Restore Eevee from death box',
      }),
    );
    expect(loadDeathBoxPokemonSetIds()).toEqual([]);
    expect(
      screen.getByRole('button', { name: 'Move Eevee to death box' }),
    ).toBeInTheDocument();
    expect(onPartyChange).toHaveBeenCalledTimes(2);
  });
});
