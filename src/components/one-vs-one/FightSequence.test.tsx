// @vitest-environment jsdom

import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import App from 'App';
import { getPresetTrainerGroups } from '../../import/legacySets/legacyPresetCatalog';
import { emptyStats } from '../../import/pokemonSet';
import {
  loadPartyPokemonSetIds,
  saveImportedPokemonSets,
  savePartyPokemonSetIds,
} from '../../import/pokemonSetStorage';
import * as autoPlan from '../../adapters/autoPlan';
import { buildSpeciesCatalog } from '../combatant/species/speciesCatalog';
import { TestPlannerWorker } from '../battle-planner/testPlannerWorker';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderFirstRunAndBunFight(
  prepare?: () => void,
  attackerName?: string,
) {
  window.localStorage.clear();
  window.sessionStorage.clear();
  prepare?.();
  const groups = getPresetTrainerGroups(
    'run-and-bun',
    9,
    buildSpeciesCatalog(9),
  );
  const { unmount } = render(
    <MemoryRouter initialEntries={['/one-vs-one']}>
      <App />
    </MemoryRouter>,
  );
  fireEvent.change(screen.getByLabelText('Preset library'), {
    target: { value: 'run-and-bun' },
  });
  const roster = screen.getByRole('region', {
    name: 'Defender trainer roster',
  });
  fireEvent.click(
    within(roster).getByRole('button', {
      name: new RegExp(groups[0].presets[0].species),
    }),
  );
  if (attackerName) {
    fireEvent.click(screen.getByText('Manage party and imported Pokemon'));
    fireEvent.click(
      screen.getByRole('button', {
        name: `Load ${attackerName} into attacker`,
      }),
    );
  }
  fireEvent.click(screen.getByRole('button', { name: 'Plan battle' }));
  return { groups, unmount };
}

describe('fight sequence', () => {
  it('keeps defender comparisons separate from the planned fight and its sequence', async () => {
    vi.stubGlobal('Worker', TestPlannerWorker);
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
    const { groups, unmount } = renderFirstRunAndBunFight();
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan battle' }));
    await waitFor(() => expect(buildFullAutoPlan).toHaveBeenCalledTimes(1));
    const originalInput = buildFullAutoPlan.mock.calls[0][0];
    const defenderPanel = screen.getByRole('article', {
      name: /Defender panel/,
    });
    const roster = within(defenderPanel).getByRole('region', {
      name: 'Defender trainer roster',
    });

    fireEvent.click(within(roster).getByRole('button', { name: 'Next fight' }));
    fireEvent.click(within(roster).getByRole('button', { name: 'Next fight' }));
    expect(within(roster).getByText(groups[2].trainerName)).toBeVisible();
    fireEvent.change(within(defenderPanel).getByLabelText('Level'), {
      target: { value: '42' },
    });
    expect(
      screen.getByText(`Current fight: ${groups[0].trainerName}`),
    ).toBeVisible();
    expect(
      screen.getByText(`Next fight: ${groups[1].trainerName}`),
    ).toBeVisible();
    expect(
      screen.getByText(
        new RegExp(`Matchups vs ${groups[2].presets[0].species}:`),
      ),
    ).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan battle' }));
    await waitFor(() => expect(buildFullAutoPlan).toHaveBeenCalledTimes(2));
    expect(buildFullAutoPlan.mock.calls[1][0].defenderRosterId).toBe(
      originalInput.defenderRosterId,
    );
    expect(buildFullAutoPlan.mock.calls[1][0].defenderRoster).toEqual(
      originalInput.defenderRoster,
    );
    expect(buildFullAutoPlan.mock.calls[1][0].futureDefenderRoster).toEqual(
      originalInput.futureDefenderRoster,
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'Continue without healing' }),
    );
    expect(
      screen.getByText(`Current fight: ${groups[1].trainerName}`),
    ).toBeVisible();
    expect(within(roster).getByText(groups[1].trainerName)).toBeVisible();
    unmount();
  });

  it('continues only with the next trainer in order', () => {
    const { groups, unmount } = renderFirstRunAndBunFight();
    fireEvent.click(screen.getByRole('button', { name: '+ End of turn' }));
    expect(
      screen.getByText(`Next fight: ${groups[1].trainerName}`),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: 'Continue without healing' }),
    );
    expect(
      screen.getByText(`Current fight: ${groups[1].trainerName}`),
    ).toBeInTheDocument();
    expect(screen.getByText('Previous fights (1)')).toBeInTheDocument();
    expect(
      screen.queryByRole('textbox', { name: 'Attacker starting Pokémon' }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Auto plan' })).toBeEnabled();
    expect(
      screen.queryByText('Manage party and imported Pokemon'),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '+ End of turn' }));
    expect(
      screen.getByText(`Next fight: ${groups[2].trainerName}`),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Heal and continue' }));
    expect(
      screen.getByText(`Current fight: ${groups[2].trainerName}`),
    ).toBeInTheDocument();
    expect(screen.getByText('Previous fights (2)')).toBeInTheDocument();
    expect(
      screen.queryByRole('textbox', { name: 'Attacker starting Pokémon' }),
    ).not.toBeInTheDocument();
    unmount();
  });

  it('opens the next ordered fight with no actions', () => {
    const { groups, unmount } = renderFirstRunAndBunFight();
    expect(
      screen.getByText(`Next fight: ${groups[1].trainerName}`),
    ).toBeInTheDocument();
    const planNextFight = screen.getByRole('button', {
      name: 'Continue without healing',
    });
    expect(planNextFight).toBeEnabled();
    fireEvent.click(planNextFight);
    expect(
      screen.getByText(`Current fight: ${groups[1].trainerName}`),
    ).toBeInTheDocument();
    expect(screen.getByText('Previous fights (1)')).toBeInTheDocument();
    const attackerPanel = screen.getByRole('article', {
      name: /Attacker panel/,
    });
    expect(
      within(attackerPanel).getByRole('button', { name: 'Change Pokémon' }),
    ).toBeDisabled();
    unmount();
  });

  it('resets the fight order to the first trainer for a new plan', () => {
    const { groups, unmount } = renderFirstRunAndBunFight();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: '+ End of turn' }));
    fireEvent.click(
      screen.getByRole('button', { name: 'Continue without healing' }),
    );
    expect(
      screen.getByText(`Current fight: ${groups[1].trainerName}`),
    ).toBeInTheDocument();

    const sequence = screen.getByRole('region', {
      name: 'Continue to another fight',
    });
    fireEvent.click(within(sequence).getByText('Previous fights (1)'));
    fireEvent.click(
      within(sequence).getByRole('button', { name: 'Start a new plan' }),
    );

    expect(
      screen.getByText(`Current fight: ${groups[0].trainerName}`),
    ).toBeInTheDocument();
    expect(screen.queryByText('Previous fights (1)')).not.toBeInTheDocument();
    unmount();
  });

  it('adds an auto-planned box Pokémon to the saved party when there is room', async () => {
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
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const buildFullAutoPlan = vi
      .spyOn(autoPlan, 'buildFullAutoPlan')
      .mockReturnValue({
        startingAttackerId: 'lead',
        attackerItem: undefined,
        actions: [
          {
            id: 'switch',
            actor: 'attacker',
            type: 'switch',
            targetPokemonId: 'box',
          },
        ],
        itemChanges: {},
        outcome: 'guaranteed-ko',
        safetyTierAchieved: 'no-death',
        turns: 1,
        notes: [],
      });
    const { groups, unmount } = renderFirstRunAndBunFight(() => {
      saveImportedPokemonSets([
        makeSet('lead', 'Eevee'),
        makeSet('box', 'Pikachu'),
      ]);
      savePartyPokemonSetIds(['lead']);
    }, 'Eevee');

    fireEvent.click(screen.getByRole('button', { name: '+ End of turn' }));
    fireEvent.click(
      screen.getByRole('button', { name: 'Continue without healing' }),
    );
    expect(
      screen.getByText(`Current fight: ${groups[1].trainerName}`),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan battle' }));

    await waitFor(() =>
      expect(loadPartyPokemonSetIds()).toEqual(['lead', 'box']),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan battle' }));
    await waitFor(() => expect(buildFullAutoPlan).toHaveBeenCalledTimes(2));
    expect(
      buildFullAutoPlan.mock.calls[1][0].attackerRoster.find(
        (entry) => entry.id === 'box',
      ),
    ).toMatchObject({ source: 'party' });
    unmount();
  });

  it('adds a box Pokémon between auto-planned fights while preserving the carried lead and condition', async () => {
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
    const buildFullAutoPlan = vi
      .spyOn(autoPlan, 'buildFullAutoPlan')
      .mockReturnValue({
        startingAttackerId: 'lead',
        attackerItem: undefined,
        actions: [
          {
            id: 'condition',
            actor: 'attacker',
            type: 'state',
            hp: 10,
            status: 'brn',
          },
        ],
        itemChanges: {},
        outcome: 'guaranteed-ko',
        safetyTierAchieved: 'no-death',
        turns: 1,
        notes: [],
      });
    const { groups, unmount } = renderFirstRunAndBunFight(() => {
      saveImportedPokemonSets([
        makeSet('lead', 'Eevee'),
        makeSet('box', 'Pikachu'),
      ]);
      savePartyPokemonSetIds(['lead']);
    }, 'Eevee');

    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan battle' }));
    await waitFor(() => expect(buildFullAutoPlan).toHaveBeenCalledTimes(1));
    fireEvent.click(
      screen.getByRole('button', { name: 'Continue without healing' }),
    );
    expect(
      screen.getByText(`Current fight: ${groups[1].trainerName}`),
    ).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Add from box'), {
      target: { value: 'box' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add to party' }));
    expect(loadPartyPokemonSetIds()).toEqual(['lead', 'box']);
    const party = within(
      screen.getByRole('region', { name: 'Battle planner' }),
    ).getByRole('region', { name: 'Your party' });
    expect(within(party).getByText('Pikachu')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan battle' }));
    await waitFor(() => expect(buildFullAutoPlan).toHaveBeenCalledTimes(2));
    const input = buildFullAutoPlan.mock.calls[1][0];
    expect(input.attackerRosterId).toBe('lead');
    expect(input.initialPartyState?.lead).toMatchObject({
      hp: { min: 10, max: 10 },
      status: 'brn',
    });
    expect(
      input.attackerRoster.find((entry) => entry.id === 'box'),
    ).toMatchObject({
      source: 'party',
    });
    unmount();
  });
});
