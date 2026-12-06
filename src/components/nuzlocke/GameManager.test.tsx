// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import GameManager from './GameManager';
import { encountersForGame, validateRoutes } from '../../nuzlocke/types';

afterEach(cleanup);

it('creates an editable Run & Bun game with its encounter tables', async () => {
  const onSave = vi.fn().mockResolvedValue(true);
  render(
    <GameManager
      games={[]}
      defaultGeneration={3}
      disabled={false}
      onSave={onSave}
      onDelete={vi.fn()}
    />,
  );

  fireEvent.click(
    screen.getByRole('button', { name: 'Use Run & Bun template' }),
  );
  expect(screen.getByLabelText('Game title')).toHaveValue('Run & Bun');
  expect(screen.getByLabelText('Generation')).toHaveValue('9');
  expect(
    screen.getByLabelText('Routes and possible encounters'),
  ).toHaveProperty(
    'value',
    expect.stringContaining('Meteor Falls > 1F1 [Fishing]: Magikarp 100%'),
  );
  fireEvent.change(screen.getByLabelText('Game title'), {
    target: { value: 'My Run & Bun' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save game' }));

  await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
  const [gameId, input] = onSave.mock.calls[0];
  expect(gameId).toBeUndefined();
  expect(input.name).toBe('My Run & Bun');
  const validated = validateRoutes(input.routes);
  expect(validated.messages).toEqual([]);
  expect(validated.routes).toBeDefined();
  const encounters = encountersForGame({ routes: input.routes });
  expect(
    encounters.find((encounter) => encounter.route === 'Meteor Falls'),
  ).toMatchObject({
    areas: expect.arrayContaining([
      expect.objectContaining({
        name: '1F1',
        methods: expect.arrayContaining([
          expect.objectContaining({
            name: 'Fishing',
            encounters: ['Magikarp'],
            rates: { Magikarp: 100 },
          }),
        ]),
      }),
    ]),
  });
  expect(
    encounters.find((encounter) => encounter.route === 'Lavaridge Town'),
  ).toBeDefined();

  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'New game' })).toBeVisible(),
  );
  fireEvent.click(screen.getByRole('button', { name: 'New game' }));
  expect(screen.getByLabelText('Game title')).toHaveValue('');
  expect(screen.getByLabelText('Generation')).toHaveValue('3');
  expect(screen.getByLabelText('Routes and possible encounters')).toHaveValue(
    '',
  );
});
