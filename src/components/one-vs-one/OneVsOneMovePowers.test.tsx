// @vitest-environment jsdom

import { fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import type { PresetLibraryId } from '../../import/legacySets/legacyPresetCatalog';
import OneVsOneMode from './OneVsOneMode';

describe('one vs one library move powers', () => {
  it('updates the displayed move power when switching libraries', () => {
    function Harness() {
      const [presetLibraryId, setLibrary] =
        useState<PresetLibraryId>('standard');
      return (
        <MemoryRouter>
          <button onClick={() => setLibrary('run-and-bun')}>
            Use Run &amp; Bun
          </button>
          <button onClick={() => setLibrary('standard')}>Use standard</button>
          <Routes>
            <Route
              element={
                <Outlet
                  context={{
                    generation: 9,
                    presetLibraryId,
                    isUserLibrarySelected: false,
                  }}
                />
              }
            >
              <Route path="/" element={<OneVsOneMode />} />
            </Route>
          </Routes>
        </MemoryRouter>
      );
    }

    render(<Harness />);
    const picker = screen.getAllByLabelText('Move 1 name')[0];
    fireEvent.focus(picker);
    fireEvent.change(picker, { target: { value: 'Mega Drain' } });
    fireEvent.click(screen.getByRole('option', { name: /Mega Drain/ }));
    expect(screen.getByText('Special · Grass · 40 BP')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Use Run & Bun' }));
    expect(screen.getByText('Special · Grass · 60 BP')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Use standard' }));
    expect(screen.getByText('Special · Grass · 40 BP')).toBeInTheDocument();
  });
});
