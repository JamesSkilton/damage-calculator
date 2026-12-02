// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import type { MoveOption } from './moveOptions';
import { getTypeColor, getTypeIcon } from '../shared/typeIcon';
import SearchableMovePicker from './SearchableMovePicker';

afterEach(cleanup);

const sampleMoves: MoveOption[] = [
  { name: 'Earthquake', type: 'Ground', basePower: 100, category: 'Physical' },
  { name: 'Thunderbolt', type: 'Electric', basePower: 90, category: 'Special' },
  { name: 'Thunder Wave', type: 'Electric', basePower: 0, category: 'Status' },
  { name: 'Ice Beam', type: 'Ice', basePower: 90, category: 'Special' },
];

describe('SearchableMovePicker', () => {
  it('shows the type icon and base power for a selected move when closed', () => {
    render(
      <SearchableMovePicker
        value="Earthquake"
        options={sampleMoves}
        onSelect={vi.fn()}
        ariaLabel="Move selection"
      />,
    );

    const input = screen.getByLabelText('Move selection');
    expect(input).toHaveValue('');
    expect(input).toHaveAttribute('placeholder', 'Earthquake');
    expect(
      document.querySelector('.type-badge[title="Ground"]'),
    ).toBeInTheDocument();
    expect(screen.getByText('BP: 100')).toBeInTheDocument();
  });

  it('shows a status indicator for a selected status move when closed', () => {
    render(
      <SearchableMovePicker
        value="Thunder Wave"
        options={sampleMoves}
        onSelect={vi.fn()}
        ariaLabel="Move selection"
      />,
    );

    expect(screen.getByText('Status')).toBeInTheDocument();
    expect(screen.queryByText(/BP:/)).not.toBeInTheDocument();
  });

  it('falls back to plain text when the selected value has no matching option', () => {
    render(
      <SearchableMovePicker
        value="Some Stale Move"
        options={sampleMoves}
        onSelect={vi.fn()}
        ariaLabel="Move selection"
      />,
    );

    const input = screen.getByLabelText('Move selection');
    expect(input).toHaveValue('');
    expect(input).toHaveAttribute('placeholder', 'Some Stale Move');
    expect(screen.queryByText('BP:', { exact: false })).not.toBeInTheDocument();
  });

  it('filters moves and selects a result by keyboard', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <SearchableMovePicker
        value=""
        options={sampleMoves}
        onSelect={onSelect}
        ariaLabel="Move selection"
      />,
    );

    const input = screen.getByLabelText('Move selection');
    await user.click(input);
    expect(input).toHaveAttribute('aria-expanded', 'true');
    await user.type(input, 'THUND');
    expect(screen.getAllByRole('option')).toHaveLength(2);
    expect(
      screen.queryByRole('option', { name: /Earthquake/ }),
    ).not.toBeInTheDocument();
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}');

    expect(onSelect).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenCalledWith('Thunder Wave');
    expect(input).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('shows an unselectable empty state for unmatched searches', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <SearchableMovePicker
        value=""
        options={sampleMoves}
        onSelect={onSelect}
        ariaLabel="Move selection"
      />,
    );

    await user.type(screen.getByLabelText('Move selection'), 'not a move');
    expect(
      screen.getByRole('option', { name: 'No moves found' }),
    ).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('reopens the selected move and displays the newly selected move', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const { rerender } = render(
      <SearchableMovePicker
        value="Earthquake"
        options={sampleMoves}
        onSelect={onSelect}
        ariaLabel="Move selection"
      />,
    );

    const input = screen.getByLabelText('Move selection');
    await user.click(input);
    await user.type(input, 'Ice');
    await user.click(screen.getByRole('option', { name: /Ice Beam/ }));
    expect(onSelect).toHaveBeenCalledWith('Ice Beam');

    rerender(
      <SearchableMovePicker
        value="Ice Beam"
        options={sampleMoves}
        onSelect={onSelect}
        ariaLabel="Move selection"
      />,
    );

    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(input).toHaveAttribute('placeholder', 'Ice Beam');
    expect(screen.getByText('BP: 90')).toBeInTheDocument();
    await user.click(input);
    expect(screen.getByRole('listbox')).toBeInTheDocument();
  });
});

describe('move type icons', () => {
  it('provides icons and colors for the listed move types', () => {
    for (const move of sampleMoves) {
      expect(getTypeIcon(move.type)).toBeTruthy();
      expect(getTypeColor(move.type)).toMatch(/^#/);
    }
  });

  it('provides a color but no icon for typeless and Stellar moves', () => {
    for (const type of ['???', 'Stellar']) {
      expect(getTypeIcon(type)).toBeUndefined();
      expect(getTypeColor(type)).toBeTruthy();
    }
  });
});
