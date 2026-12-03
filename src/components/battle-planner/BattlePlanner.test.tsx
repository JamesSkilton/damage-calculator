// @vitest-environment jsdom

import { useState, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { buildBattlePlanResults } from 'adapters/battlePlan';
import type { BattlePlanAction } from 'domain/battlePlan';
import { createBattleFieldDraft } from '../combatant/shared/battleFieldDraft';
import { createTeamDraft } from '../combatant/shared/combatantDraft';
import { createMoveDraft } from '../combatant/moves/moveDraft';
import { createMoveOption } from '../combatant/moves/moveOptions';
import BattlePlanner from './BattlePlanner';

describe('battle planner turn summary', () => {
  const team = createTeamDraft(9);
  const attacker = {
    ...team.attacker,
    level: 10,
    item: undefined,
    moves: ['Tackle'],
  };
  const defender = {
    ...team.defender,
    level: 10,
    currentHp: 18,
    ivs: { ...team.defender.ivs, hp: 21 },
    item: 'Oran Berry',
  };
  const field = createBattleFieldDraft(9);
  const move = createMoveDraft('Tackle');
  const attackerRoster = [
    {
      id: 'attacker',
      label: 'Attacker',
      source: 'current',
      combatant: attacker,
      moves: [move],
    },
  ];
  const defenderRoster = [
    {
      id: 'defender',
      label: 'Defender',
      source: 'current',
      combatant: defender,
      moves: [],
    },
  ];
  const base = {
    generation: 9 as const,
    attacker,
    defender,
    field,
    attackerRoster,
    defenderRoster,
    attackerRosterId: 'attacker',
    defenderRosterId: 'defender',
  };
  const hit: BattlePlanAction = {
    id: 'hit',
    actor: 'attacker',
    type: 'move',
    move,
  };
  const end: BattlePlanAction = {
    id: 'end',
    actor: 'attacker',
    type: 'end-turn',
  };
  const renderPlan = (actions: BattlePlanAction[]) =>
    renderToStaticMarkup(
      <BattlePlanner
        {...base}
        availableMoves={[]}
        attackerMoves={[move]}
        defenderMoves={[]}
        actions={actions}
        onActionsChange={() => {}}
        onBack={() => {}}
      />,
    );

  it('defaults new planner moves to three hits while preserving edits', () => {
    const Wrapper = () => {
      const [actions, setActions] = useState<BattlePlanAction[]>([]);
      return (
        <BattlePlanner
          {...base}
          availableMoves={[createMoveOption('Tackle')]}
          attackerMoves={[move]}
          defenderMoves={[]}
          actions={actions}
          onActionsChange={setActions}
          onBack={() => {}}
        />
      );
    };
    const { unmount } = render(<Wrapper />);
    fireEvent.click(screen.getByRole('button', { name: '+ Add action' }));
    const hits = screen.getAllByLabelText('Hits');
    expect(hits).toHaveLength(2);
    expect(hits[0]).toHaveValue(3);
    expect(hits[1]).toHaveValue(3);
    fireEvent.change(hits[0], { target: { value: '5' } });
    expect(hits[0]).toHaveValue(5);
    expect(hits[1]).toHaveValue(3);
    fireEvent.change(screen.getAllByLabelText('Action')[0], {
      target: { value: 'switch' },
    });
    fireEvent.change(screen.getAllByLabelText('Action')[0], {
      target: { value: 'move' },
    });
    expect(screen.getAllByLabelText('Hits')[0]).toHaveValue(3);
    unmount();
  });

  it('shows a hit-triggered berry as a distinct healing segment in the turn summary', () => {
    const actions = [hit, end];
    const [result] = buildBattlePlanResults({ ...base, actions });
    const markup = renderPlan(actions);

    expect(result.maxHp.defender).toBe(31);
    expect(result.damage.min).toBeGreaterThan(0);
    expect(result.healing[0].amount).toEqual({ min: 10, max: 10 });
    expect(markup).toContain(
      'hp-range-bar-gain-heal" style="width:32.25806451612903%"',
    );
    expect(markup).toContain('Oran Berry healed 10 HP');
  });

  it('shows Berry Juice healing only once when the holder might be knocked out', () => {
    const [probe] = buildBattlePlanResults({ ...base, actions: [hit] });
    const juiceHolder = {
      ...defender,
      item: 'Berry Juice',
      currentHp: probe.damage.max,
    };
    const markup = renderToStaticMarkup(
      <BattlePlanner
        {...base}
        defender={juiceHolder}
        defenderRoster={[{ ...defenderRoster[0], combatant: juiceHolder }]}
        availableMoves={[]}
        attackerMoves={[move]}
        defenderMoves={[]}
        actions={[hit, end]}
        onActionsChange={() => {}}
        onBack={() => {}}
      />,
    );

    expect(markup.match(/Berry Juice \(possibly\) restored/g)).toHaveLength(1);
  });

  it('does not attribute old healing to a later HP correction', () => {
    const actions: BattlePlanAction[] = [
      hit,
      { id: 'correct', actor: 'defender', type: 'state', hp: 7 },
      end,
    ];
    const markup = renderPlan(actions);

    expect(markup).not.toContain('hp-range-bar-gain-heal"');
    expect(markup).toContain('Oran Berry restored 10 HP');
  });

  it('orders HP sections to match the action cards', () => {
    const defenderMove: BattlePlanAction = {
      id: 'defender-hit',
      actor: 'defender',
      type: 'move',
      move,
    };
    const hpOrder = (actions: BattlePlanAction[]) =>
      renderPlan(actions).match(/(?:Attacker|Defender) remaining/g);

    expect(hpOrder([hit, defenderMove, end])).toEqual([
      'Attacker remaining',
      'Defender remaining',
    ]);
    expect(hpOrder([defenderMove, hit, end])).toEqual([
      'Defender remaining',
      'Attacker remaining',
    ]);
  });

  it('orders each turn independently and ignores state adjustments', () => {
    const defenderMove: BattlePlanAction = {
      id: 'defender-hit',
      actor: 'defender',
      type: 'move',
      move,
    };
    const markup = renderPlan([
      { id: 'state', actor: 'attacker', type: 'state', status: 'par' },
      defenderMove,
      hit,
      end,
      { ...hit, id: 'second-hit' },
      { ...defenderMove, id: 'second-defender-hit' },
      { ...end, id: 'second-end' },
    ]);

    expect(markup.match(/(?:Attacker|Defender) remaining/g)).toEqual([
      'Defender remaining',
      'Attacker remaining',
      'Attacker remaining',
      'Defender remaining',
    ]);
  });

  it('puts a switching side first when its switch is the first action', () => {
    const markup = renderPlan([
      {
        id: 'switch',
        actor: 'defender',
        type: 'switch',
        targetPokemonId: 'defender',
      },
      hit,
      end,
    ]);

    expect(markup.match(/(?:Attacker|Defender) remaining/g)).toEqual([
      'Defender remaining',
      'Attacker remaining',
    ]);
  });

  it('lets the planner start with a roster Pokémon without loading it into the panel', () => {
    const reserve = {
      ...attacker,
      name: 'Reserve',
      species: 'Bulbasaur',
    };
    const Wrapper = () => {
      const [actions, setActions] = useState<BattlePlanAction[]>([]);
      return (
        <BattlePlanner
          {...base}
          attackerRoster={[
            ...attackerRoster,
            {
              id: 'reserve',
              label: 'Reserve',
              source: 'box',
              combatant: reserve,
              moves: [move],
            },
          ]}
          availableMoves={[]}
          attackerMoves={[move]}
          defenderMoves={[]}
          actions={actions}
          onActionsChange={setActions}
          onBack={() => {}}
        />
      );
    };
    const { unmount } = render(<Wrapper />);

    fireEvent.focus(
      screen.getByRole('textbox', { name: 'Attacker starting Pokémon' }),
    );
    fireEvent.click(
      within(
        screen.getByRole('listbox', {
          name: 'Attacker starting Pokémon options',
        }),
      ).getByRole('option', { name: /Reserve/ }),
    );
    fireEvent.click(screen.getByRole('button', { name: '+ Add action' }));

    expect(
      screen.getByRole('textbox', { name: 'Attacker starting Pokémon' }),
    ).toHaveAttribute('placeholder', 'Reserve');
    expect(
      Array.from(
        screen.getAllByLabelText('Actor')[0].querySelectorAll('option'),
      ).map((option) => option.textContent),
    ).toContain('Attacker: Reserve');
    unmount();
  });

  it('can open the next fight without actions in the current fight', () => {
    const onContinue =
      vi.fn<
        NonNullable<ComponentProps<typeof BattlePlanner>['onContinueFight']>
      >();
    const { unmount } = render(
      <BattlePlanner
        {...base}
        availableMoves={[]}
        attackerMoves={[move]}
        defenderMoves={[]}
        actions={[]}
        onActionsChange={() => {}}
        onBack={() => {}}
        nextFightName="Next trainer"
        onContinueFight={onContinue}
      />,
    );

    const planNextFight = screen.getByRole('button', {
      name: 'Plan next fight',
    });
    expect(planNextFight).toBeEnabled();
    fireEvent.click(planNextFight);

    expect(onContinue).toHaveBeenCalledOnce();
    expect(onContinue.mock.calls[0][0].results).toEqual([]);
    unmount();
  });

  it('allows auto planning with carried party condition', () => {
    const { unmount } = render(
      <BattlePlanner
        {...base}
        initialPartyState={{
          attacker: {
            hp: { min: 20, max: 20 },
            maxHp: 31,
            item: attacker.item,
            itemState: 'held',
          },
        }}
        availableMoves={[]}
        attackerMoves={[move]}
        defenderMoves={[]}
        actions={[]}
        onActionsChange={() => {}}
        onBack={() => {}}
      />,
    );

    expect(
      screen.getByRole('button', { name: 'Auto plan battle' }),
    ).toBeEnabled();
    unmount();
  });

  it('shows conditional responses for a zero-risk auto plan', () => {
    const { unmount } = render(
      <BattlePlanner
        {...base}
        availableMoves={[]}
        attackerMoves={[move]}
        defenderMoves={[]}
        actions={[]}
        onActionsChange={() => {}}
        onBack={() => {}}
      />,
    );

    fireEvent.change(
      screen.getByRole('combobox', { name: 'Auto plan safety' }),
      {
        target: { value: 'crit-safe' },
      },
    );
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan battle' }));

    expect(
      screen.getByText('Show conditional safety-tier responses'),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/The tree covers this matchup/),
    ).toBeInTheDocument();
    unmount();
  });

  it('continues with the original lead and the party state after a switch', () => {
    const roster = [
      ...attackerRoster,
      {
        id: 'reserve',
        label: 'Reserve',
        source: 'party',
        combatant: { ...attacker, name: 'Reserve' },
        moves: [move],
      },
    ];
    const onContinue =
      vi.fn<
        NonNullable<ComponentProps<typeof BattlePlanner>['onContinueFight']>
      >();
    const actions: BattlePlanAction[] = [
      { id: 'state', actor: 'attacker', type: 'state', hp: 10, status: 'brn' },
      {
        id: 'switch',
        actor: 'attacker',
        type: 'switch',
        targetPokemonId: 'reserve',
      },
    ];
    const { unmount } = render(
      <BattlePlanner
        {...base}
        attackerRoster={roster}
        availableMoves={[]}
        attackerMoves={[move]}
        defenderMoves={[]}
        actions={actions}
        onActionsChange={() => {}}
        onBack={() => {}}
        nextFightName="Next trainer"
        onContinueFight={onContinue}
      />,
    );
    expect(
      screen.getByText('Next fight in order: Next trainer'),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: 'Continue to next fight' }),
    );
    expect(onContinue).toHaveBeenCalledOnce();
    const continuation = onContinue.mock.calls[0][0];
    expect(continuation.leadId).toBe('attacker');
    expect(continuation.healed).toBe(false);
    expect(continuation.partyState.attacker).toMatchObject({
      hp: { min: 10, max: 10 },
      status: 'brn',
    });
    unmount();

    const next = render(
      <BattlePlanner
        {...base}
        attackerRoster={continuation.roster}
        attackerRosterId={continuation.leadId}
        initialPartyState={continuation.partyState}
        lockAttackerLead
        availableMoves={[]}
        attackerMoves={[move]}
        defenderMoves={[]}
        actions={[]}
        onActionsChange={() => {}}
        onBack={() => {}}
      />,
    );
    expect(
      screen.queryByRole('textbox', { name: 'Attacker starting Pokémon' }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Auto plan battle' }),
    ).toBeEnabled();
    next.unmount();
  });

  it('requires an available replacement when the carried lead fainted', () => {
    const onStartingAttackerChange = vi.fn();
    const { unmount } = render(
      <BattlePlanner
        {...base}
        attackerRoster={[
          ...attackerRoster,
          {
            id: 'reserve',
            label: 'Reserve',
            source: 'party',
            combatant: attacker,
            moves: [move],
          },
        ]}
        initialPartyState={{
          attacker: { hp: { min: 0, max: 0 }, maxHp: 31, itemState: 'held' },
          reserve: { hp: { min: 31, max: 31 }, maxHp: 31, itemState: 'held' },
        }}
        lockAttackerLead
        onStartingAttackerChange={onStartingAttackerChange}
        availableMoves={[]}
        attackerMoves={[move]}
        defenderMoves={[]}
        actions={[]}
        onActionsChange={() => {}}
        onBack={() => {}}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Choose an available');
    expect(screen.getByRole('button', { name: '+ Add action' })).toBeDisabled();
    fireEvent.focus(
      screen.getByRole('textbox', { name: 'Attacker starting Pokémon' }),
    );
    fireEvent.click(
      within(
        screen.getByRole('listbox', {
          name: 'Attacker starting Pokémon options',
        }),
      ).getByRole('option', { name: /Reserve/ }),
    );
    expect(onStartingAttackerChange).toHaveBeenCalledWith('reserve');
    expect(screen.getByRole('button', { name: '+ Add action' })).toBeEnabled();
    unmount();
  });

  it('keeps the carried lead locked while it may still be alive', () => {
    const { unmount } = render(
      <BattlePlanner
        {...base}
        initialPartyState={{
          attacker: {
            hp: { min: 0, max: 1 },
            maxHp: 31,
            itemState: 'held',
          },
        }}
        lockAttackerLead
        originalAttackerLeadId="attacker"
        availableMoves={[]}
        attackerMoves={[move]}
        defenderMoves={[]}
        actions={[]}
        onActionsChange={() => {}}
        onBack={() => {}}
      />,
    );

    expect(
      screen.queryByRole('textbox', { name: 'Attacker starting Pokémon' }),
    ).not.toBeInTheDocument();
    unmount();
  });

  it('applies a healing break before continuing', () => {
    const onContinue =
      vi.fn<
        NonNullable<ComponentProps<typeof BattlePlanner>['onContinueFight']>
      >();
    const { unmount } = render(
      <BattlePlanner
        {...base}
        availableMoves={[]}
        attackerMoves={[move]}
        defenderMoves={[]}
        actions={[
          {
            id: 'state',
            actor: 'attacker',
            type: 'state',
            hp: 10,
            status: 'brn',
          },
        ]}
        onActionsChange={() => {}}
        onBack={() => {}}
        nextFightName="Next trainer"
        onContinueFight={onContinue}
      />,
    );
    fireEvent.click(screen.getByLabelText('Healing break before next fight'));
    fireEvent.click(
      screen.getByRole('button', { name: 'Continue to next fight' }),
    );
    const continuation = onContinue.mock.calls[0][0];
    expect(continuation.healed).toBe(true);
    expect(continuation.partyState.attacker.status).toBeUndefined();
    expect(continuation.partyState.attacker.hp.min).toBeGreaterThan(10);
    expect(continuation.partyState.attacker.hp.min).toBe(
      continuation.partyState.attacker.maxHp,
    );
    unmount();
  });

  it('shows a carried status on the first action of the next fight', () => {
    const { unmount } = render(
      <BattlePlanner
        {...base}
        initialPartyState={{
          attacker: {
            hp: { min: 20, max: 20 },
            maxHp: 31,
            status: 'par',
            itemState: 'held',
          },
        }}
        availableMoves={[]}
        attackerMoves={[move]}
        defenderMoves={[]}
        actions={[
          {
            id: 'skip',
            actor: 'attacker',
            type: 'move',
            move: { ...move, skipped: true },
          },
        ]}
        onActionsChange={() => {}}
        onBack={() => {}}
      />,
    );
    expect(
      screen.getByRole('option', { name: 'No move (Paralyzed)' }),
    ).toBeInTheDocument();
    unmount();
  });
});
