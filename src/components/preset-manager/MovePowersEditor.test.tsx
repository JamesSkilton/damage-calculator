// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { MovePowerOverride } from '../../presets/movePowers';
import type { UserPresetLibraryState } from '../../presets/remote/useUserPresetLibrary';
import { createMoveOption } from '../combatant/moves/moveOptions';
import MovePowersEditor from './MovePowersEditor';

describe('move power editor', () => {
  it('saves and resets an override without removing other generations', async () => {
    const saved = vi.fn();
    const other = { generation: 8 as const, move: 'Tackle', basePower: 50 };
    function Harness() {
      const [movePowers, setMovePowers] = useState<MovePowerOverride[]>([
        other,
      ]);
      const library = {
        movePowers,
        canEdit: true,
        busy: false,
        saveMovePowers: async (entries: MovePowerOverride[]) => {
          saved(entries);
          setMovePowers(entries);
          return true;
        },
      } as UserPresetLibraryState;
      return (
        <MovePowersEditor
          library={library}
          generation={9}
          availableMoves={[
            createMoveOption('Mega Drain', 'Grass', 40, 'Special'),
          ]}
          onMessage={() => {}}
        />
      );
    }

    render(<Harness />);
    fireEvent.focus(screen.getByLabelText('Move power move'));
    fireEvent.click(screen.getByRole('option', { name: /Mega Drain/ }));
    fireEvent.change(screen.getByLabelText('Base power'), {
      target: { value: '60' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(saved).toHaveBeenLastCalledWith([
        other,
        { generation: 9, move: 'Mega Drain', basePower: 60 },
      ]),
    );
    expect(
      screen.getByRole('button', { name: 'Reset Mega Drain base power' }),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: 'Reset Mega Drain base power' }),
    );
    await waitFor(() => expect(saved).toHaveBeenLastCalledWith([other]));
  });
});
