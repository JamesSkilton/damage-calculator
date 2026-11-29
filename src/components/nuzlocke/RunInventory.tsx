import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Generations } from 'calc-runtime/core/data';
import '../combatant/shared/SearchableTypePicker.css';
import './RunInventory.css';
import {
  MAX_INVENTORY_ITEMS,
  MAX_ITEM_QUANTITY,
  MAX_TITLE_LENGTH,
  type RunInventoryItem,
} from '../../nuzlocke/types';

const inventorySuggestions = Array.from(
  new Set([
    'Antidote',
    'Awakening',
    'Burn Heal',
    'Ether',
    'Elixir',
    'Escape Rope',
    'Full Heal',
    'Full Restore',
    'Great Ball',
    'Hyper Potion',
    'Ice Heal',
    'Max Elixir',
    'Max Ether',
    'Max Potion',
    'Max Repel',
    'Max Revive',
    'Paralyze Heal',
    'Poké Ball',
    'Potion',
    'Rare Candy',
    'Repel',
    'Revive',
    'Super Potion',
    'Super Repel',
    'Ultra Ball',
    ...([1, 2, 3, 4, 5, 6, 7, 8, 9] as const).flatMap((generation) =>
      Array.from(Generations.get(generation).items, (item) => item.name),
    ),
  ]),
).sort((a, b) => a.localeCompare(b));

interface Props {
  inventory: RunInventoryItem[];
  disabled: boolean;
  onSave: (inventory: RunInventoryItem[]) => Promise<boolean>;
}

function InventoryItemPicker({
  value,
  disabled,
  onChange,
}: {
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [highlighted, setHighlighted] = useState(-1);
  const [dropUp, setDropUp] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const listId = useId();
  const matches = inventorySuggestions.filter((item) =>
    item.toLowerCase().includes(value.trim().toLowerCase()),
  );

  useLayoutEffect(() => {
    if (!open || !inputRef.current || !listRef.current) return;
    const updatePlacement = () => {
      const input = inputRef.current?.getBoundingClientRect();
      const list = listRef.current?.getBoundingClientRect();
      if (input && list)
        setDropUp(
          window.innerHeight - input.bottom < list.height &&
            input.top > window.innerHeight - input.bottom,
        );
    };
    updatePlacement();
    window.addEventListener('resize', updatePlacement);
    window.addEventListener('scroll', updatePlacement, true);
    return () => {
      window.removeEventListener('resize', updatePlacement);
      window.removeEventListener('scroll', updatePlacement, true);
    };
  }, [open, matches.length]);

  const select = (item: string) => {
    onChange(item);
    inputRef.current?.focus();
    setOpen(false);
    setHighlighted(-1);
  };

  return (
    <div className="searchable-type-picker">
      <input
        ref={inputRef}
        id="inventory-name"
        className="form-control"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open && !disabled}
        aria-controls={open && !disabled ? listId : undefined}
        aria-activedescendant={
          open && highlighted >= 0 ? `${listId}-${highlighted}` : undefined
        }
        placeholder="Search or type an item"
        maxLength={MAX_TITLE_LENGTH}
        required
        disabled={disabled}
        value={value}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onBlur={() => {
          setOpen(false);
          setHighlighted(-1);
        }}
        onChange={(event) => {
          onChange(event.target.value);
          setOpen(true);
          setHighlighted(-1);
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setOpen(true);
            if (matches.length === 0) return;
            const next =
              event.key === 'ArrowDown'
                ? Math.min(highlighted + 1, matches.length - 1)
                : Math.max(highlighted - 1, 0);
            setHighlighted(next);
            listRef.current?.children[next]?.scrollIntoView?.({
              block: 'nearest',
            });
          } else if (event.key === 'Escape' && open) {
            event.preventDefault();
            setOpen(false);
            setHighlighted(-1);
          } else if (
            event.key === 'Enter' &&
            open &&
            highlighted >= 0 &&
            matches[highlighted]
          ) {
            event.preventDefault();
            select(matches[highlighted]);
          }
        }}
      />
      {open && !disabled && (
        <ul
          id={listId}
          ref={listRef}
          className={`type-options-dropdown${dropUp ? ' drop-up' : ''}`}
          role="listbox"
          aria-label="Item suggestions"
        >
          {matches.map((item, index) => (
            <li
              id={`${listId}-${index}`}
              key={item}
              className={`type-option${highlighted === index ? ' highlighted' : ''}`}
              role="option"
              aria-selected={highlighted === index}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => select(item)}
            >
              {item}
            </li>
          ))}
          {matches.length === 0 && (
            <li className="type-option-empty">Use the name you typed.</li>
          )}
        </ul>
      )}
    </div>
  );
}

function InventoryRow({
  item,
  disabled,
  onUpdate,
  onRemove,
}: {
  item: RunInventoryItem;
  disabled: boolean;
  onUpdate: (quantity: number) => void;
  onRemove: () => void;
}) {
  const [quantity, setQuantity] = useState(String(item.quantity));
  const quantityId = useId();
  return (
    <li className="list-group-item">
      <form
        className="d-flex flex-wrap align-items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          onUpdate(Number(quantity));
        }}
      >
        <strong className="flex-grow-1 align-self-center">{item.name}</strong>
        <div>
          <label className="visually-hidden" htmlFor={quantityId}>
            Quantity of {item.name}
          </label>
          <input
            id={quantityId}
            className="form-control form-control-sm"
            type="number"
            min="1"
            max={MAX_ITEM_QUANTITY}
            step="1"
            required
            value={quantity}
            disabled={disabled}
            onChange={(event) => setQuantity(event.target.value)}
          />
        </div>
        <button className="btn btn-sm btn-outline-primary" disabled={disabled}>
          Save quantity
        </button>
        <button
          type="button"
          className="btn btn-sm btn-outline-danger"
          disabled={disabled}
          onClick={onRemove}
          aria-label={`Remove ${item.name}`}
        >
          Remove
        </button>
      </form>
    </li>
  );
}

export default function RunInventory({ inventory, disabled, onSave }: Props) {
  const [name, setName] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [error, setError] = useState('');

  const addItem = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setError('Enter an item name.');
      return;
    }
    if (
      inventory.some(
        (item) => item.name.toLowerCase() === trimmed.toLowerCase(),
      )
    ) {
      setError(
        'This item is already in your inventory. Update its quantity below.',
      );
      return;
    }
    if (inventory.length >= MAX_INVENTORY_ITEMS) {
      setError(`Inventory is limited to ${MAX_INVENTORY_ITEMS} items.`);
      return;
    }
    setError('');
    if (
      await onSave([
        ...inventory,
        { name: trimmed, quantity: Number(quantity) },
      ])
    ) {
      setName('');
      setQuantity('1');
    }
  };

  return (
    <section
      className="d-flex flex-column gap-3"
      aria-labelledby="inventory-heading"
    >
      <div>
        <h4 id="inventory-heading" className="h5 mb-1">
          Inventory
        </h4>
        <p className="text-body-secondary mb-0">
          Track the items you have in this playthrough. Choose a suggestion or
          type a custom name.
        </p>
      </div>
      <form
        className="row g-2 align-items-end inventory-form"
        onSubmit={(event) => {
          event.preventDefault();
          void addItem();
        }}
      >
        <div className="col-sm-6">
          <label className="form-label" htmlFor="inventory-name">
            Item name
          </label>
          <InventoryItemPicker
            disabled={disabled}
            value={name}
            onChange={setName}
          />
        </div>
        <div className="col-sm-3">
          <label className="form-label" htmlFor="inventory-quantity">
            Quantity
          </label>
          <input
            id="inventory-quantity"
            className="form-control"
            type="number"
            min="1"
            max={MAX_ITEM_QUANTITY}
            step="1"
            required
            disabled={disabled}
            value={quantity}
            onChange={(event) => setQuantity(event.target.value)}
          />
        </div>
        <div className="col-auto">
          <button className="btn btn-primary" disabled={disabled}>
            Add item
          </button>
        </div>
      </form>
      {error && (
        <p className="text-danger mb-0" role="alert">
          {error}
        </p>
      )}
      {inventory.length === 0 ? (
        <p className="text-body-secondary mb-0">No items added yet.</p>
      ) : (
        <ul className="list-group">
          {inventory.map((item) => (
            <InventoryRow
              key={`${item.name}-${item.quantity}`}
              item={item}
              disabled={disabled}
              onUpdate={(quantity) =>
                void onSave(
                  inventory.map((entry) =>
                    entry.name === item.name ? { ...entry, quantity } : entry,
                  ),
                )
              }
              onRemove={() =>
                void onSave(
                  inventory.filter((entry) => entry.name !== item.name),
                )
              }
            />
          ))}
        </ul>
      )}
    </section>
  );
}
