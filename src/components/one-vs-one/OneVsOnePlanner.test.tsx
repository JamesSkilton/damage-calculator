// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import App from 'App';
import { emptyStats } from '../../import/pokemonSet';
import {
  saveImportedPokemonSets,
  savePartyPokemonSetIds,
  loadImportedPokemonSets,
  loadPartyPokemonSetIds,
} from '../../import/pokemonSetStorage';
import * as autoPlan from 'adapters/autoPlan';
import { createMoveDraft } from '../combatant/moves/moveDraft';
import { TestPlannerWorker } from '../battle-planner/testPlannerWorker';

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('one-vs-one battle planner', () => {
  it.each(['imported-bunnelby', 'nuzlocke-bunnelby'])(
    'updates the selected Pokémon when an evolution is imported (%s)',
    async (id) => {
      saveImportedPokemonSets([
        {
          id,
          generation: 9,
          species: 'Bunnelby',
          level: 10,
          nature: 'Serious',
          evs: emptyStats(0),
          ivs: emptyStats(31),
          moves: ['Tackle'],
        },
      ]);
      savePartyPokemonSetIds([id]);
      render(
        <MemoryRouter initialEntries={['/one-vs-one']}>
          <App />
        </MemoryRouter>,
      );
      fireEvent.click(screen.getByText('Manage party and imported Pokemon'));
      fireEvent.click(
        screen.getAllByRole('button', { name: 'Load Bunnelby into attacker' })[0],
      );
      fireEvent.change(screen.getByLabelText('Import Pokemon sets'), {
        target: {
          value: 'Diggersby\nAbility: Huge Power\nLevel: 25\n- Earthquake',
        },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Import sets' }));

      await waitFor(() =>
        expect(loadImportedPokemonSets()).toMatchObject([
          {
            id,
            species: 'Diggersby',
            ability: 'Huge Power',
            level: 25,
            moves: ['Earthquake'],
          },
        ]),
      );
      expect(loadPartyPokemonSetIds()).toEqual([id]);
      expect(
        screen.getByRole('button', { name: 'Load Diggersby into attacker' }),
      ).toBeInTheDocument();
      const attacker = screen.getByRole('article', { name: /Attacker panel/ });
      expect(within(attacker).getByText('Earthquake')).toBeVisible();
    },
  );

  it('applies auto-plan actions when the current attacker is not saved in the box', async () => {
    vi.stubGlobal('Worker', TestPlannerWorker);
    vi.spyOn(autoPlan, 'buildFullAutoPlan').mockReturnValue({
      startingAttackerId: 'current-attacker',
      attackerItem: undefined,
      actions: [
        {
          id: 'hit',
          actor: 'attacker',
          type: 'move',
          move: createMoveDraft('Tackle'),
        },
      ],
      itemChanges: {},
      outcome: 'guaranteed-ko',
      safetyTierAchieved: 'no-death',
      turns: 1,
      notes: [],
    });

    render(
      <MemoryRouter initialEntries={['/one-vs-one']}>
        <App />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Plan battle' }));
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan battle' }));

    expect(await screen.findByLabelText('Actor')).toBeInTheDocument();
    expect(
      screen.getByText(/saved party was not updated/i),
    ).toBeVisible();
    expect(loadPartyPokemonSetIds()).toEqual([]);
  });

  it('lets the defender panel compare another Pokémon without changing the planned defender', async () => {
    vi.stubGlobal('Worker', TestPlannerWorker);
    const makeSet = (id: string, species: string) => ({
      id,
      generation: 9 as const,
      species,
      level: 50,
      nature: 'Serious',
      evs: emptyStats(0),
      ivs: emptyStats(31),
      moves: ['Tackle'],
    });
    saveImportedPokemonSets([
      makeSet('eevee', 'Eevee'),
      makeSet('pikachu', 'Pikachu'),
    ]);
    const buildFullAutoPlan = vi
      .spyOn(autoPlan, 'buildFullAutoPlan')
      .mockReturnValue({
        startingAttackerId: 'current-attacker',
        attackerItem: undefined,
        actions: [],
        itemChanges: {},
        outcome: 'no-ko',
        safetyTierAchieved: 'no-death',
        turns: 0,
        notes: [],
      });
    render(
      <MemoryRouter initialEntries={['/one-vs-one']}>
        <App />
      </MemoryRouter>,
    );
    const selectDefender = (name: string) => {
      const defender = screen.getByRole('article', { name: /Defender panel/ });
      fireEvent.click(
        within(defender).getByRole('button', { name: 'Change Pokémon' }),
      );
      const picker = within(defender).getByRole('textbox', { name: 'Pokémon' });
      fireEvent.focus(picker);
      fireEvent.change(picker, { target: { value: name } });
      fireEvent.click(
        within(defender).getByRole('option', {
          name: new RegExp(`${name} \\[Imported\\]`),
        }),
      );
      fireEvent.click(within(defender).getByRole('button', { name: 'Done' }));
    };
    selectDefender('Eevee');
    fireEvent.click(screen.getByRole('button', { name: 'Plan battle' }));
    selectDefender('Pikachu');
    expect(
      screen.getByText('Matchups vs Pikachu:', { exact: false }),
    ).toBeVisible();
    expect(
      screen.getByRole('textbox', { name: 'Defender starting Pokémon' }),
    ).toHaveAttribute('placeholder', 'Eevee');

    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan battle' }));
    await waitFor(() => expect(buildFullAutoPlan).toHaveBeenCalledOnce());
    const input = buildFullAutoPlan.mock.calls[0][0];
    expect(
      input.defenderRoster.find((entry) => entry.id === input.defenderRosterId)
        ?.combatant.species,
    ).toBe('Eevee');
  });

  it('keeps the existing party when replacement is declined and selects a box lead when accepted', async () => {
    vi.stubGlobal('Worker', TestPlannerWorker);
    const makeSet = (id: string, species: string) => ({
      id,
      generation: 9 as const,
      species,
      level: 50,
      nature: 'Serious',
      evs: emptyStats(0),
      ivs: emptyStats(31),
      moves: ['Tackle'],
      item: 'Oran Berry',
    });
    saveImportedPokemonSets([
      makeSet('old', 'Pikachu'),
      makeSet('lead', 'Eevee'),
    ]);
    savePartyPokemonSetIds(['old']);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    vi.spyOn(autoPlan, 'buildFullAutoPlan').mockReturnValue({
      startingAttackerId: 'lead',
      attackerItem: 'Oran Berry',
      actions: [
        {
          id: 'hit',
          actor: 'attacker',
          type: 'move',
          move: createMoveDraft('Tackle'),
        },
      ],
      itemChanges: {},
      outcome: 'guaranteed-ko',
      safetyTierAchieved: 'no-death',
      turns: 1,
      notes: [],
    });
    render(
      <MemoryRouter initialEntries={['/one-vs-one']}>
        <App />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByText('Manage party and imported Pokemon'));
    fireEvent.click(
      screen.getByRole('button', { name: 'Load Pikachu into attacker' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Plan battle' }));
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan battle' }));
    expect(loadPartyPokemonSetIds()).toEqual(['old']);
    expect(
      await screen.findByText('The existing party was kept.'),
    ).toBeInTheDocument();

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan battle' }));
    await waitFor(() => expect(loadPartyPokemonSetIds()).toEqual(['lead']));
    expect(
      screen.getByRole('textbox', { name: 'Attacker starting Pokémon' }),
    ).toHaveAttribute('placeholder', 'Eevee');
    const party = within(
      screen.getByRole('region', { name: 'Battle planner' }),
    ).getByRole('region', { name: 'Your party' });
    expect(within(party).getByText('Oran Berry')).toBeInTheDocument();
  });

  it('replaces the party with the planned lead and switches and shows their held items', async () => {
    vi.stubGlobal('Worker', TestPlannerWorker);
    const makeSet = (id: string, species: string, item: string) => ({
      id,
      generation: 9 as const,
      species,
      level: 50,
      nature: 'Serious',
      evs: emptyStats(0),
      ivs: emptyStats(31),
      moves: ['Tackle'],
      item,
    });
    saveImportedPokemonSets([
      makeSet('old', 'Pikachu', 'Light Ball'),
      makeSet('lead', 'Eevee', 'Oran Berry'),
      makeSet('switch', 'Charmander', 'Charcoal'),
    ]);
    savePartyPokemonSetIds(['old']);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.spyOn(autoPlan, 'buildFullAutoPlan').mockReturnValue({
      startingAttackerId: 'lead',
      attackerItem: 'Oran Berry',
      actions: [
        {
          id: 'hit',
          actor: 'attacker',
          type: 'move',
          move: createMoveDraft('Tackle'),
        },
        {
          id: 'switch',
          actor: 'attacker',
          type: 'switch',
          targetPokemonId: 'switch',
        },
      ],
      itemChanges: { switch: 'Leftovers' },
      outcome: 'guaranteed-ko',
      safetyTierAchieved: 'no-death',
      turns: 1,
      notes: [],
    });

    render(
      <MemoryRouter initialEntries={['/one-v-one']}>
        <App />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByText('Manage party and imported Pokemon'));
    fireEvent.click(
      screen.getByRole('button', { name: 'Load Pikachu into attacker' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Plan battle' }));
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan battle' }));

    await waitFor(() =>
      expect(loadPartyPokemonSetIds()).toEqual(['lead', 'switch']),
    );
    const table = within(
      screen.getByRole('region', { name: 'Battle planner' }),
    ).getByRole('region', { name: 'Your party' });
    expect(within(table).getByText('Eevee')).toBeInTheDocument();
    expect(within(table).getByText('Oran Berry')).toBeInTheDocument();
    expect(within(table).getByText('Charmander')).toBeInTheDocument();
    expect(within(table).getByText('Leftovers')).toBeInTheDocument();
    expect(within(table).getByText('Charcoal')).toBeInTheDocument();
    expect(within(table).queryByText('Pikachu')).not.toBeInTheDocument();
    expect(
      await screen.findByRole('button', { name: 'Remove Eevee from party' }),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole('button', {
        name: 'Remove Charmander from party',
      }),
    ).toBeInTheDocument();
  });

  it('shows both sides of the matchup and edits their critical hits independently', () => {
    saveImportedPokemonSets([
      {
        id: 'pikachu',
        generation: 9,
        species: 'Pikachu',
        level: 50,
        nature: 'Serious',
        evs: emptyStats(0),
        ivs: emptyStats(31),
        moves: ['Thunderbolt', 'Karate Chop', 'Bullet Seed', 'Double Kick'],
      },
      {
        id: 'eevee',
        generation: 9,
        species: 'Eevee',
        level: 50,
        nature: 'Serious',
        evs: emptyStats(0),
        ivs: emptyStats(31),
        moves: ['Tackle', 'Bullet Seed', 'Triple Axel', 'Population Bomb'],
      },
    ]);

    render(
      <MemoryRouter initialEntries={['/one-vs-one']}>
        <App />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByText('Manage party and imported Pokemon'));
    fireEvent.click(
      screen.getByRole('button', {
        name: /^Load Pikachu into attacker(?:;|$)/,
      }),
    );
    const defenderPanel = screen.getByRole('article', {
      name: /Defender panel/,
    });
    fireEvent.click(
      within(defenderPanel).getByRole('button', { name: 'Change Pokémon' }),
    );
    const picker = within(defenderPanel).getByRole('textbox', {
      name: 'Pokémon',
    });
    fireEvent.focus(picker);
    fireEvent.change(picker, { target: { value: 'Eevee' } });
    fireEvent.click(
      within(defenderPanel).getByRole('option', { name: /Eevee \[Imported\]/ }),
    );

    const attacker = screen.getByRole('region', { name: 'Attacker damage' });
    const defender = screen.getByRole('region', { name: 'Defender damage' });
    expect(within(attacker).getByText(/^Thunderbolt/)).toBeVisible();
    expect(within(attacker).getByText('Karate Chop')).toBeVisible();
    expect(within(attacker).getByText('Bullet Seed')).toBeVisible();
    expect(within(attacker).getByText('Double Kick')).toBeVisible();
    expect(
      within(attacker).queryByLabelText('Move 1 hits'),
    ).not.toBeInTheDocument();
    expect(within(attacker).getByLabelText('Move 4 hits')).toBeDisabled();
    const attackerHits = within(attacker).getByLabelText('Move 3 hits');
    const defenderHits = within(defender).getByLabelText('Move 2 hits');
    const attackerBullet = within(attacker)
      .getByText('Bullet Seed')
      .closest<HTMLElement>('.calc-attack-row')!;
    const initialDamage =
      attackerBullet.querySelector('.calc-damage-range')!.textContent;
    fireEvent.change(attackerHits, { target: { value: '5' } });
    expect(attackerHits).toHaveValue('5');
    expect(
      within(attacker).queryByText(/Bullet Seed · \d+ hits/),
    ).not.toBeInTheDocument();
    expect(
      attackerBullet.querySelector('.calc-damage-range')!.textContent,
    ).not.toBe(initialDamage);
    expect(defenderHits).toHaveValue('3');
    fireEvent.change(defenderHits, { target: { value: '2' } });
    expect(defenderHits).toHaveValue('2');
    expect(attackerHits).toHaveValue('5');
    fireEvent.change(within(defender).getByLabelText('Move 3 hits'), {
      target: { value: '1' },
    });
    expect(within(defender).getByText('Triple Axel')).toBeVisible();
    fireEvent.change(within(defender).getByLabelText('Move 4 hits'), {
      target: { value: '10' },
    });
    expect(within(defender).getByLabelText('Move 4 hits')).toHaveValue('10');
    const karateRow = within(attacker)
      .getByText('Karate Chop')
      .closest<HTMLElement>('.calc-attack-row')!;
    fireEvent.click(within(karateRow).getByRole('button', { name: 'Change' }));
    const movePicker = within(karateRow).getByRole('textbox', {
      name: 'Move 2',
    });
    fireEvent.focus(movePicker);
    fireEvent.change(movePicker, { target: { value: 'Double Hit' } });
    fireEvent.click(
      within(karateRow).getByRole('option', { name: /Double Hit/ }),
    );
    expect(within(attacker).getByText('Double Hit')).toBeVisible();
    expect(within(defender).getByText(/^Tackle/)).toBeVisible();
    const defenderDamage = defender.querySelector('.calc-damage-range')!;
    const damageBeforeReflect = defenderDamage.textContent;
    const attackerSide = screen.getByRole('group', {
      name: 'Screens and hazards: Attacker side',
    });
    fireEvent.click(within(attackerSide).getByLabelText('Reflect'));
    expect(defenderDamage.textContent).not.toBe(damageBeforeReflect);
    const attackerCrit = within(attacker).getByLabelText('Move 1 critical hit');
    const defenderCrit = within(defender).getByLabelText('Move 1 critical hit');
    fireEvent.click(defenderCrit);
    expect(defenderCrit).toBeChecked();
    expect(attackerCrit).not.toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: 'Plan battle' }));
    expect(
      screen.getByRole('region', { name: 'Battle planner' }),
    ).toBeVisible();
  });

  it('opens matchup settings from the box and preserves changes', () => {
    const app = () => (
      <MemoryRouter initialEntries={['/one-vs-one']}>
        <App />
      </MemoryRouter>
    );
    const { unmount } = render(app());
    fireEvent.click(screen.getByText('Manage party and imported Pokemon'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole('button', { name: 'Matchup badge settings' }),
    );
    const dialog = screen.getByRole('dialog', { name: 'Matchups vs Defender' });
    expect(
      within(dialog).getByText(
        /Speed compares battle stats before move priority/,
      ),
    ).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Lives badge threshold')).toHaveValue(
      4,
    );
    fireEvent.change(within(dialog).getByLabelText('Lives badge threshold'), {
      target: { value: '2' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    unmount();
    render(app());
    fireEvent.click(screen.getByText('Manage party and imported Pokemon'));
    fireEvent.click(
      screen.getByRole('button', { name: 'Matchup badge settings' }),
    );
    expect(screen.getByLabelText('Lives badge threshold')).toHaveValue(2);
    fireEvent.keyDown(document, { key: 'Escape', code: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('keeps the plan open when selecting a Pokemon from the box', () => {
    saveImportedPokemonSets([
      {
        id: 'pikachu',
        generation: 9,
        species: 'Pikachu',
        level: 50,
        nature: 'Serious',
        evs: emptyStats(0),
        ivs: emptyStats(31),
        moves: ['Thunderbolt'],
      },
      {
        id: 'eevee',
        generation: 9,
        species: 'Eevee',
        level: 50,
        nature: 'Serious',
        evs: emptyStats(0),
        ivs: emptyStats(31),
        moves: ['Tackle'],
      },
    ]);
    savePartyPokemonSetIds(['pikachu', 'eevee']);

    const { container } = render(
      <MemoryRouter initialEntries={['/one-vs-one']}>
        <App />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Plan battle' }));
    fireEvent.click(screen.getByRole('button', { name: '+ Add action' }));
    fireEvent.change(screen.getAllByLabelText('Actor')[0], {
      target: { value: 'attacker' },
    });

    expect(
      screen.getByText('Manage party and imported Pokemon').closest('details'),
    ).toHaveAttribute('open');

    const eeveeButtons = screen.getAllByRole('button', {
      name: 'Load Eevee into attacker',
    });
    fireEvent.click(eeveeButtons.at(-1)!);

    expect(
      screen.getByRole('region', { name: 'Battle planner' }),
    ).toBeInTheDocument();
    expect(
      container.querySelector('.battle-plan-step .battle-plan-sprite'),
    ).toHaveAttribute('alt', 'Eevee');
    expect(screen.getAllByLabelText('Actor')[0]).toHaveDisplayValue(
      'Attacker: Eevee',
    );
    expect(screen.getAllByRole('button', { name: /Remove turn/ })).toHaveLength(
      1,
    );
  });

  it('edits a switched-in attacker from the attacker panel', () => {
    saveImportedPokemonSets([
      {
        id: 'pikachu',
        generation: 9,
        species: 'Pikachu',
        item: 'Oran Berry',
        level: 50,
        nature: 'Serious',
        evs: emptyStats(0),
        ivs: emptyStats(31),
        moves: ['Thunderbolt'],
      },
      {
        id: 'eevee',
        generation: 9,
        species: 'Eevee',
        level: 50,
        nature: 'Serious',
        evs: emptyStats(0),
        ivs: emptyStats(31),
        moves: ['Tackle'],
      },
    ]);
    savePartyPokemonSetIds(['pikachu', 'eevee']);

    render(
      <MemoryRouter initialEntries={['/one-vs-one']}>
        <App />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Plan battle' }));
    fireEvent.click(screen.getByRole('button', { name: '+ Add action' }));
    fireEvent.change(screen.getAllByLabelText('Actor')[0], {
      target: { value: 'attacker' },
    });
    fireEvent.change(screen.getAllByLabelText('Action')[0], {
      target: { value: 'switch' },
    });
    fireEvent.click(
      screen
        .getAllByRole('button', { name: 'Load Eevee into attacker' })
        .at(-1)!,
    );
    fireEvent.click(screen.getByRole('button', { name: '+ Add action' }));
    fireEvent.change(screen.getAllByLabelText('Actor')[1], {
      target: { value: 'attacker' },
    });

    const panel = screen.getByRole('article', { name: /Attacker panel/ });
    expect(within(panel).getByRole('heading', { name: 'Eevee' })).toBeVisible();
    const item = within(panel).getByRole('textbox', { name: 'Item' });
    fireEvent.focus(item);
    fireEvent.change(item, { target: { value: 'Sitrus Berry' } });
    fireEvent.click(
      within(panel).getByRole('option', { name: 'Sitrus Berry' }),
    );

    expect(
      within(
        screen.getByRole('region', { name: 'Battle planner' }),
      ).getAllByAltText('Sitrus Berry'),
    ).not.toHaveLength(0);
  });

  it('saves an edited box item across sessions without changing the planned Pokémon', () => {
    saveImportedPokemonSets([
      {
        id: 'pikachu',
        generation: 9,
        species: 'Pikachu',
        item: 'Oran Berry',
        level: 50,
        nature: 'Serious',
        evs: emptyStats(0),
        ivs: emptyStats(31),
        moves: ['Thunderbolt'],
      },
      {
        id: 'eevee',
        generation: 9,
        species: 'Eevee',
        level: 50,
        nature: 'Serious',
        evs: emptyStats(0),
        ivs: emptyStats(31),
        moves: ['Tackle'],
      },
    ]);
    const app = () => (
      <MemoryRouter initialEntries={['/one-vs-one']}>
        <App />
      </MemoryRouter>
    );
    const { unmount } = render(app());
    fireEvent.click(screen.getByRole('button', { name: 'Plan battle' }));
    fireEvent.focus(
      screen.getByRole('textbox', { name: 'Attacker starting Pokémon' }),
    );
    fireEvent.click(screen.getByRole('option', { name: /Eevee/ }));
    fireEvent.click(
      screen.getByRole('button', {
        name: /^Load Pikachu into attacker(?:;|$)/,
      }),
    );

    const panel = screen.getByRole('article', { name: /Attacker panel/ });
    const item = within(panel).getByRole('textbox', { name: 'Item' });
    fireEvent.focus(item);
    fireEvent.change(item, { target: { value: 'Sitrus Berry' } });
    fireEvent.click(
      within(panel).getByRole('option', { name: 'Sitrus Berry' }),
    );

    expect(loadImportedPokemonSets()).toMatchObject([
      { id: 'pikachu', item: 'Sitrus Berry' },
      { id: 'eevee' },
    ]);
    expect(
      screen.getByRole('textbox', { name: 'Attacker starting Pokémon' }),
    ).toHaveAttribute('placeholder', 'Pikachu');
    expect(
      within(panel).getByText(/Item changes are saved automatically/),
    ).toBeInTheDocument();

    fireEvent.click(within(panel).getByRole('button', { name: 'Clear Item' }));
    expect(loadImportedPokemonSets()[0].item).toBeUndefined();
    fireEvent.focus(item);
    fireEvent.change(item, { target: { value: 'Sitrus Berry' } });
    fireEvent.click(
      within(panel).getByRole('option', { name: 'Sitrus Berry' }),
    );

    unmount();
    sessionStorage.clear();
    render(app());
    expect(loadImportedPokemonSets()[0].item).toBe('Sitrus Berry');
    expect(screen.getByText('Sitrus Berry')).toBeInTheDocument();
  });
});
