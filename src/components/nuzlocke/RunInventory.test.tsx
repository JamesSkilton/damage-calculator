// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import RunInventory from './RunInventory';

afterEach(cleanup);

describe('run inventory', () => {
  it('offers item suggestions while allowing custom names', () => {
    render(<RunInventory inventory={[]} disabled={false} onSave={vi.fn()} />);
    const input = screen.getByRole('combobox', { name: 'Item name' });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'Potion' } });
    expect(screen.getByRole('option', { name: 'Potion' })).toBeVisible();
    expect(
      screen.queryByRole('option', { name: 'Leftovers' }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('option', { name: 'Potion' }));
    expect(input).toHaveValue('Potion');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: 'Custom item' } });
    expect(input).toHaveValue('Custom item');
  });

  it('supports keyboard selection and closing the dropdown', () => {
    render(<RunInventory inventory={[]} disabled={false} onSave={vi.fn()} />);
    const input = screen.getByRole('combobox', { name: 'Item name' });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'leftovers' } });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input).toHaveValue('Leftovers');
    expect(input).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(input);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input).toHaveAttribute('aria-expanded', 'false');
  });

  it('adds an item and rejects duplicate names', async () => {
    const onSave = vi.fn().mockResolvedValue(true);
    const { rerender } = render(
      <RunInventory inventory={[]} disabled={false} onSave={onSave} />,
    );
    fireEvent.change(screen.getByLabelText('Item name'), {
      target: { value: ' Potion ' },
    });
    fireEvent.change(screen.getByLabelText('Quantity'), {
      target: { value: '3' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add item' }));
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith([{ name: 'Potion', quantity: 3 }]),
    );
    rerender(
      <RunInventory
        inventory={[{ name: 'Potion', quantity: 3 }]}
        disabled={false}
        onSave={onSave}
      />,
    );
    fireEvent.change(screen.getByLabelText('Item name'), {
      target: { value: 'potion' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add item' }));
    expect(screen.getByRole('alert')).toHaveTextContent(
      'already in your inventory',
    );
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('updates and removes items', () => {
    const onSave = vi.fn().mockResolvedValue(true);
    render(
      <RunInventory
        inventory={[{ name: 'Potion', quantity: 3 }]}
        disabled={false}
        onSave={onSave}
      />,
    );
    fireEvent.change(screen.getByLabelText('Quantity of Potion'), {
      target: { value: '2' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save quantity' }));
    expect(onSave).toHaveBeenCalledWith([{ name: 'Potion', quantity: 2 }]);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Potion' }));
    expect(onSave).toHaveBeenCalledWith([]);
  });

  it('retains the entry when saving fails', async () => {
    const onSave = vi.fn().mockResolvedValue(false);
    render(<RunInventory inventory={[]} disabled={false} onSave={onSave} />);
    fireEvent.change(screen.getByLabelText('Item name'), {
      target: { value: 'Potion' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add item' }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(screen.getByLabelText('Item name')).toHaveValue('Potion');
  });
});
