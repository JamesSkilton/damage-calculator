// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useUserPresetLibrary } from './useUserPresetLibrary';
import type { PresetLibraryRepository } from './types';

afterEach(() => localStorage.clear());

describe('library move power persistence', () => {
  it('keeps move powers and base stats across unrelated edits and reloads', async () => {
    const library = {
      id: 'lib',
      name: 'Test',
      createdAt: '',
      updatedAt: '',
      revision: 1,
      presetCount: 0,
    };
    const baseStats = [
      {
        generation: 9 as const,
        species: 'Pikachu',
        baseStats: { hp: 35, atk: 55, def: 40, spa: 50, spd: 50, spe: 90 },
      },
    ];
    const movePowers = [
      { generation: 9 as const, move: 'Mega Drain', basePower: 60 },
    ];
    const repo = {
      open: vi
        .fn()
        .mockResolvedValue({
          library,
          presets: [],
          baseStats,
          movePowers,
          role: 'owner',
        }),
      saveMovePowers: vi
        .fn()
        .mockResolvedValue({
          library: { ...library, revision: 2 },
          movePowers,
        }),
      saveBaseStats: vi
        .fn()
        .mockResolvedValue({ library: { ...library, revision: 3 }, baseStats }),
    } as unknown as PresetLibraryRepository;
    const { result, unmount } = renderHook(() => useUserPresetLibrary(repo));
    await act(async () => {
      await result.current.openLibrary('owner');
    });
    await act(async () => {
      await result.current.saveMovePowers(movePowers);
    });
    expect(result.current.baseStats).toEqual(baseStats);
    await act(async () => {
      await result.current.saveBaseStats(baseStats);
    });
    expect(result.current.movePowers).toEqual(movePowers);
    unmount();
    const restored = renderHook(() => useUserPresetLibrary(repo));
    await waitFor(() =>
      expect(restored.result.current.movePowers).toEqual(movePowers),
    );
    expect(restored.result.current.baseStats).toEqual(baseStats);
    restored.unmount();
  });
});
