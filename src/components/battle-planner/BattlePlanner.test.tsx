// @vitest-environment jsdom

import { useState, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { buildBattlePlanResults } from 'engine/battlePlan';
import { buildFullAutoPlan, type FullAutoPlanInput } from 'engine/autoPlan';
import type { AutoPlanResult as GreedyAutoPlanResult } from 'engine/autoPlanGreedy';
import type { AutoPlanWorkerMessage } from './autoPlanWorkerMessages';
import type { AutoPlanGreedyWorkerMessage } from './autoPlanGreedyWorkerMessages';
import type { BattlePlanAction } from 'domain/battlePlan';
import { runtimeConfig } from '../../config/runtimeConfig';
import { createBattleFieldDraft } from '../combatant/shared/battleFieldDraft';
import { createTeamDraft } from '../combatant/shared/combatantDraft';
import { createMoveDraft } from '../combatant/moves/moveDraft';
import { createMoveOption } from '../combatant/moves/moveOptions';
import BattlePlanner from './BattlePlanner';

class TestPlannerWorker {
  static latest: TestPlannerWorker;
  onmessage:
    | ((
        event: MessageEvent<
          AutoPlanWorkerMessage | AutoPlanGreedyWorkerMessage
        >,
      ) => void)
    | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  postMessage = vi.fn<(input: FullAutoPlanInput) => void>();
  terminate = vi.fn();

  constructor() {
    TestPlannerWorker.latest = this;
  }

  send(data: AutoPlanWorkerMessage | AutoPlanGreedyWorkerMessage) {
    act(() =>
      this.onmessage?.({
        data,
      } as MessageEvent<AutoPlanWorkerMessage | AutoPlanGreedyWorkerMessage>),
    );
  }
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
beforeEach(() => {
  runtimeConfig.presetApiUrl = undefined;
});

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
      name: 'Continue without healing',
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

    expect(screen.getByRole('button', { name: 'Auto plan' })).toBeEnabled();
    unmount();
  });

  it('does not offer additions when the carried party already has six members', () => {
    const roster = [
      ...attackerRoster,
      ...Array.from({ length: 5 }, (_, index) => ({
        ...attackerRoster[0],
        id: `party-${index}`,
        source: 'party',
      })),
      { ...attackerRoster[0], id: 'box', source: 'box' },
    ];
    const { unmount } = render(
      <BattlePlanner
        {...base}
        attackerRoster={roster}
        availableMoves={[]}
        attackerMoves={[move]}
        defenderMoves={[]}
        actions={[]}
        onActionsChange={() => {}}
        onAddPartyMember={() => undefined}
        onBack={() => {}}
      />,
    );

    expect(screen.getByText('Your party is full.')).toBeVisible();
    expect(
      screen.queryByRole('button', { name: 'Add to party' }),
    ).not.toBeInTheDocument();
    unmount();
  });

  it('keeps auto plan settings in a reopenable dialog without starting a search', () => {
    vi.stubGlobal('Worker', TestPlannerWorker);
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

    expect(screen.queryByLabelText('Auto plan safety')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    expect(screen.getByRole('dialog', { name: 'Auto plan' })).toBeVisible();
    expect(screen.getByLabelText('Auto plan safety')).toHaveValue('no-death');
    expect(screen.getByLabelText('Continue with')).toHaveValue('adjust');
    expect(
      screen.getByRole('button', { name: 'Plan from here' }),
    ).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Auto plan search width'), {
      target: { value: '10' },
    });
    expect(
      screen.getByLabelText('Counter candidates per opponent'),
    ).toHaveValue('3');
    const counterSwitches = screen.getByRole('checkbox', {
      name: 'Search switches to counters (experimental)',
    });
    expect(counterSwitches).not.toBeChecked();
    fireEvent.click(counterSwitches);
    expect(screen.getByLabelText('Search budget (nodes)')).toHaveValue(1500);
    fireEvent.change(screen.getByLabelText('Search budget (nodes)'), {
      target: { value: '0' },
    });
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Enter a positive whole number',
    );
    expect(
      screen.getByRole('button', { name: 'Auto plan battle' }),
    ).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Search budget (nodes)'), {
      target: { value: '3000' },
    });
    fireEvent.change(screen.getByLabelText('Counter candidates per opponent'), {
      target: { value: '5' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    expect(screen.getByLabelText('Auto plan search width')).toHaveValue('10');
    expect(
      screen.getByLabelText('Counter candidates per opponent'),
    ).toHaveValue('5');
    expect(screen.getByLabelText('Search budget (nodes)')).toHaveValue(3000);
    expect(
      screen.getByRole('checkbox', {
        name: 'Search switches to counters (experimental)',
      }),
    ).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan battle' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(TestPlannerWorker.latest.postMessage).toHaveBeenCalledOnce();
    expect(TestPlannerWorker.latest.postMessage.mock.calls[0][0].safety).toBe(
      'no-death',
    );
    expect(
      TestPlannerWorker.latest.postMessage.mock.calls[0][0]
        .counterCandidateLimit,
    ).toBe(5);
    expect(
      TestPlannerWorker.latest.postMessage.mock.calls[0][0].searchNodeBudget,
    ).toBe(3000);
    expect(
      TestPlannerWorker.latest.postMessage.mock.calls[0][0]
        .searchCounterSwitches,
    ).toBe(true);
    unmount();
  });

  it('lets the original #110 plan replace current actions when selected', () => {
    vi.stubGlobal('Worker', TestPlannerWorker);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const onActionsChange = vi.fn();
    const { unmount } = render(
      <BattlePlanner
        {...base}
        availableMoves={[]}
        attackerMoves={[move]}
        defenderMoves={[]}
        actions={[end]}
        onActionsChange={onActionsChange}
        onBack={() => {}}
      />,
    );

    fireEvent.click(
      screen.getByRole('button', { name: 'Compare #110 planner' }),
    );
    expect(TestPlannerWorker.latest.postMessage).toHaveBeenCalledOnce();
    expect(
      TestPlannerWorker.latest.postMessage.mock.calls[0][0].attackerRosterId,
    ).toBe('attacker');

    const greedyPlan: GreedyAutoPlanResult = {
      actions: [hit],
      attackerItem: undefined,
      outcome: 'guaranteed-ko',
      turns: 1,
      notes: [],
      itemChanges: {},
      startingAttackerId: 'attacker',
    };
    TestPlannerWorker.latest.send({ type: 'result', plan: greedyPlan });

    expect(
      screen.getByRole('heading', {
        name: 'Side-by-side auto-plan comparison',
      }),
    ).toBeVisible();
    expect(screen.getByText(/Guaranteed KO/)).toBeVisible();
    expect(screen.getByText(/attacker uses Tackle/i)).toBeVisible();
    expect(onActionsChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Use #110 plan' }));
    expect(confirm).toHaveBeenCalledWith(
      'Replace the current plan with an auto plan?',
    );
    expect(onActionsChange).toHaveBeenCalledWith([hit]);
    confirm.mockRestore();
    unmount();
  });

  it('does not send death-box Pokémon to auto plan', () => {
    vi.stubGlobal('Worker', TestPlannerWorker);
    const reserve = {
      ...attacker,
      name: 'Fainted reserve',
      species: 'Bulbasaur',
    };
    const { unmount } = render(
      <BattlePlanner
        {...base}
        attackerRoster={[
          ...attackerRoster,
          {
            id: 'fainted',
            label: 'Fainted reserve',
            source: 'box',
            combatant: reserve,
            moves: [move],
          },
        ]}
        excludedAttackerPokemonIds={['fainted']}
        availableMoves={[]}
        attackerMoves={[move]}
        defenderMoves={[]}
        actions={[]}
        onActionsChange={() => {}}
        onBack={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan battle' }));

    expect(
      TestPlannerWorker.latest.postMessage.mock.calls[0][0].attackerRoster.map(
        (entry) => entry.id,
      ),
    ).toEqual(['attacker']);
    unmount();
  });

  it('requires a non-death-box starting Pokémon for auto plan', () => {
    vi.stubGlobal('Worker', TestPlannerWorker);
    const previousWorker = TestPlannerWorker.latest;
    const { unmount } = render(
      <BattlePlanner
        {...base}
        excludedAttackerPokemonIds={['attacker']}
        availableMoves={[]}
        attackerMoves={[move]}
        defenderMoves={[]}
        actions={[]}
        onActionsChange={() => {}}
        onBack={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan battle' }));

    expect(
      screen.getByText(/Choose a Pokémon outside the Death box/),
    ).toBeVisible();
    expect(TestPlannerWorker.latest).toBe(previousWorker);
    unmount();
  });

  it('plans from completed actions without replacing the entered turns', () => {
    vi.stubGlobal('Worker', TestPlannerWorker);
    const onActionsChange = vi.fn();
    const onAutoPlanPartyChange = vi.fn();
    const onStartingAttackerChange = vi.fn();
    const { unmount } = render(
      <BattlePlanner
        {...base}
        availableMoves={[]}
        attackerMoves={[move]}
        defenderMoves={[]}
        actions={[hit, end]}
        onActionsChange={onActionsChange}
        onAutoPlanPartyChange={onAutoPlanPartyChange}
        onStartingAttackerChange={onStartingAttackerChange}
        onBack={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.change(screen.getByLabelText('Auto plan safety'), {
      target: { value: 'any' },
    });
    fireEvent.change(screen.getByLabelText('Continue with'), {
      target: { value: 'fixed' },
    });
    fireEvent.change(screen.getByLabelText('Search budget (nodes)'), {
      target: { value: '3000' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Plan from here' }));
    const worker = TestPlannerWorker.latest;
    const input = worker.postMessage.mock.calls[0][0];
    expect(input.continuationActions).toEqual([hit, end]);
    expect(input.searchNodeBudget).toBe(3000);
    const plan = buildFullAutoPlan(input);
    expect(plan.actions.length).toBeGreaterThan(2);
    worker.send({
      type: 'result',
      plan: { ...plan, itemChanges: { attacker: 'Choice Band' } },
    });
    expect(onActionsChange).toHaveBeenCalledWith(
      expect.arrayContaining([hit, end]),
    );
    expect(onActionsChange.mock.calls[0][0].slice(0, 2)).toEqual([hit, end]);
    expect(onAutoPlanPartyChange).not.toHaveBeenCalled();
    expect(onStartingAttackerChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.click(screen.getByRole('button', { name: 'Plan from here' }));
    expect(
      TestPlannerWorker.latest.postMessage.mock.calls[0][0].attackerRoster[0]
        .combatant.item,
    ).toBeUndefined();
    unmount();
  });

  it('asks for an unfinished turn to be closed before continuing', () => {
    vi.stubGlobal('Worker', TestPlannerWorker);
    const { unmount } = render(
      <BattlePlanner
        {...base}
        availableMoves={[]}
        attackerMoves={[move]}
        defenderMoves={[]}
        actions={[hit]}
        onActionsChange={() => {}}
        onBack={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.click(screen.getByRole('button', { name: 'Plan from here' }));
    expect(screen.getByText('Complete the current turn first.')).toBeVisible();
    unmount();
  });

  it('offers setup changes separately from mid-battle continuation', () => {
    vi.stubGlobal('Worker', TestPlannerWorker);
    const onActionsChange = vi.fn();
    const onAutoPlanPartyChange = vi.fn();
    const { unmount } = render(
      <BattlePlanner
        {...base}
        attackerRoster={[
          { ...attackerRoster[0], source: 'party' },
          {
            ...attackerRoster[0],
            id: 'box',
            label: 'Box Pokémon',
            source: 'box',
          },
        ]}
        availableMoves={[]}
        attackerMoves={[move]}
        defenderMoves={[]}
        actions={[hit, end]}
        onActionsChange={onActionsChange}
        onAutoPlanPartyChange={onAutoPlanPartyChange}
        onBack={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.change(screen.getByLabelText('Auto plan safety'), {
      target: { value: 'any' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Plan from here' }));
    expect(TestPlannerWorker.latest.postMessage.mock.calls[0][0]).toMatchObject(
      {
        continuationActions: [hit, end],
        allowContinuationSetupChanges: true,
      },
    );
    const worker = TestPlannerWorker.latest;
    const plan = buildFullAutoPlan(worker.postMessage.mock.calls[0][0]);
    const itemChange: BattlePlanAction = {
      id: 'items',
      type: 'state',
      actor: 'attacker',
      itemChanges: { attacker: 'Oran Berry' },
    };
    const switchAction: BattlePlanAction = {
      id: 'switch-box',
      type: 'switch',
      actor: 'attacker',
      targetPokemonId: 'box',
    };
    worker.send({
      type: 'result',
      plan: {
        ...plan,
        actions: [hit, end, itemChange, switchAction],
        itemChanges: { attacker: 'Oran Berry' },
      },
    });
    expect(onAutoPlanPartyChange).toHaveBeenCalledWith(['attacker', 'box']);
    expect(onActionsChange).toHaveBeenCalledWith([
      hit,
      end,
      itemChange,
      switchAction,
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.click(screen.getByRole('button', { name: 'Plan from here' }));
    expect(
      TestPlannerWorker.latest.postMessage.mock.calls[0][0].attackerRoster[0]
        .combatant.item,
    ).toBeUndefined();
    unmount();
  });

  it('carries items assigned during a plan into the next fight', () => {
    const onContinue =
      vi.fn<
        NonNullable<ComponentProps<typeof BattlePlanner>['onContinueFight']>
      >();
    const actions: BattlePlanAction[] = [
      hit,
      end,
      {
        id: 'items',
        type: 'state',
        actor: 'attacker',
        itemChanges: { attacker: 'Leftovers' },
      },
    ];
    const { unmount } = render(
      <BattlePlanner
        {...base}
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
    expect(screen.getByText('Attacker: give Leftovers')).toBeVisible();
    fireEvent.click(
      screen.getByRole('button', { name: 'Continue without healing' }),
    );
    expect(onContinue).toHaveBeenCalledOnce();
    expect(onContinue.mock.calls[0][0].roster[0].combatant.item).toBe(
      'Leftovers',
    );
    expect(onContinue.mock.calls[0][0].partyState.attacker.item).toBe(
      'Leftovers',
    );
    unmount();
  });

  it('shows conditional responses for a zero-risk auto plan', () => {
    vi.stubGlobal('Worker', TestPlannerWorker);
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

    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.change(
      screen.getByRole('combobox', { name: 'Auto plan safety' }),
      {
        target: { value: 'crit-safe' },
      },
    );
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan battle' }));
    const worker = TestPlannerWorker.latest;
    worker.send({
      type: 'progress',
      progress: {
        message: 'Search complete',
        completed: 2,
        skipped: 2,
        total: 4,
      },
    });
    expect(screen.getByRole('progressbar')).toHaveAttribute(
      'aria-valuenow',
      '99',
    );
    worker.send({
      type: 'result',
      plan: {
        ...buildFullAutoPlan(worker.postMessage.mock.calls[0][0]),
        outcome: 'guaranteed-ko',
        notes: ['Example plan summary note'],
      },
    });
    expect(screen.getByRole('progressbar')).toHaveAttribute(
      'aria-valuenow',
      '100',
    );

    expect(
      screen.getByText('Show conditional safety-tier responses'),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/The tree covers this matchup/),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/Defeats the whole opposing party/),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText('Example plan summary note'),
    ).not.toBeInTheDocument();
    unmount();
  });

  it('does not apply a fallback plan that fails the requested safety setting', () => {
    vi.stubGlobal('Worker', TestPlannerWorker);
    const onActionsChange = vi.fn();
    const onAutoPlanPartyChange = vi.fn();
    const { unmount } = render(
      <BattlePlanner
        {...base}
        availableMoves={[]}
        attackerMoves={[move]}
        defenderMoves={[]}
        actions={[]}
        onActionsChange={onActionsChange}
        onAutoPlanPartyChange={onAutoPlanPartyChange}
        onBack={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.change(screen.getByLabelText('Auto plan safety'), {
      target: { value: 'no-death' },
    });
    expect(
      screen.getByText(/three highest-ranked opponent moves/),
    ).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan battle' }));
    const worker = TestPlannerWorker.latest;
    worker.send({
      type: 'result',
      plan: {
        ...buildFullAutoPlan(worker.postMessage.mock.calls[0][0]),
        actions: [hit],
        outcome: 'risky-ko',
        safetyTierAchieved: 'any',
      },
    });

    expect(onActionsChange).not.toHaveBeenCalled();
    expect(onAutoPlanPartyChange).not.toHaveBeenCalled();
    expect(
      screen.getByText('No plan found at the requested safety setting.'),
    ).toBeVisible();
    expect(screen.getByText(/less safe plan was not applied/)).toBeVisible();
    unmount();
  });

  it('explains an incomplete strict search without calling it a less safe plan', () => {
    vi.stubGlobal('Worker', TestPlannerWorker);
    const onActionsChange = vi.fn();
    const { unmount } = render(
      <BattlePlanner
        {...base}
        availableMoves={[]}
        attackerMoves={[move]}
        defenderMoves={[]}
        actions={[]}
        onActionsChange={onActionsChange}
        onBack={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.change(screen.getByLabelText('Auto plan safety'), {
      target: { value: 'no-death' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan battle' }));
    const worker = TestPlannerWorker.latest;
    worker.send({
      type: 'result',
      plan: {
        ...buildFullAutoPlan(worker.postMessage.mock.calls[0][0]),
        actions: [hit],
        outcome: 'no-ko',
        safetyTierAchieved: undefined,
        notes: ['Incomplete plan: 1 opponent remains undefeated.'],
      },
    });

    expect(onActionsChange).not.toHaveBeenCalled();
    expect(
      screen.getByText('Incomplete plan: 1 opponent remains undefeated.'),
    ).toBeVisible();
    expect(screen.queryByText(/less safe plan was not applied/)).toBeNull();
    unmount();
  });

  it('exports the current plan alongside the original auto-plan attempt', async () => {
    vi.stubGlobal('Worker', TestPlannerWorker);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    function Harness() {
      const [actions, setActions] = useState<BattlePlanAction[]>([]);
      return (
        <>
          <button onClick={() => setActions([hit, end])}>
            Set manual plan
          </button>
          <BattlePlanner
            {...base}
            currentFightName="Example trainer"
            availableMoves={[]}
            attackerMoves={[move]}
            defenderMoves={[]}
            actions={actions}
            onActionsChange={setActions}
            onBack={() => {}}
          />
        </>
      );
    }

    const { unmount } = render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.change(screen.getByLabelText('Auto plan safety'), {
      target: { value: 'no-death' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Auto plan battle' }));
    const worker = TestPlannerWorker.latest;
    worker.send({
      type: 'result',
      plan: {
        ...buildFullAutoPlan(worker.postMessage.mock.calls[0][0]),
        actions: [hit],
        outcome: 'risky-ko',
        safetyTierAchieved: 'any',
        itemChanges: { attacker: undefined },
        decisionTrace: [
          {
            decision: 'matchup',
            option: 'Tackle',
            cost: 1,
            status: 'rejected',
            reason: 'unsafe roll',
          },
        ],
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Set manual plan' }));
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.change(screen.getByLabelText('Auto plan safety'), {
      target: { value: 'any' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByText('Share plan summary'));
    fireEvent.click(screen.getByRole('button', { name: 'Generate summary' }));

    const summary = screen.getByLabelText(
      'Plan summary',
    ) as HTMLTextAreaElement;
    expect(JSON.parse(summary.value)).toMatchObject({
      fightName: 'Example trainer',
      currentBattle: {
        input: { safety: 'any' },
        actions: [{ id: 'hit', move: { name: 'Tackle' } }, { id: 'end' }],
        results: expect.arrayContaining([
          expect.objectContaining({
            actionId: 'hit',
            attackerHp: expect.any(Object),
          }),
        ]),
      },
      lastAutoPlan: {
        input: { safety: 'no-death' },
        result: {
          safetyTierAchieved: 'any',
          itemChanges: { attacker: null },
          decisionTraceCount: 1,
          detailsIncluded: false,
        },
      },
    });
    expect(summary.value).not.toContain('unsafe roll');
    fireEvent.click(
      screen.getByLabelText(
        /Include full search trace and conditional responses/,
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Generate summary' }));
    const detailedSummary = screen.getByLabelText(
      'Plan summary',
    ) as HTMLTextAreaElement;
    expect(detailedSummary.value).toContain('unsafe roll');
    fireEvent.click(screen.getByRole('button', { name: 'Copy summary' }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(detailedSummary.value),
    );
    expect(screen.getByText('Copied.')).toBeVisible();
    writeText.mockRejectedValueOnce(new Error('Clipboard denied'));
    fireEvent.click(screen.getByRole('button', { name: 'Copy summary' }));
    await waitFor(() =>
      expect(screen.getByText(/copy it manually/)).toBeVisible(),
    );
    unmount();
  });

  it('restores and submits the opponent probability threshold from a summary', () => {
    vi.stubGlobal('Worker', TestPlannerWorker);
    const savedInput: FullAutoPlanInput = {
      ...base,
      useRunAndBunAi: true,
      safety: 'no-death',
      opponentMoves: { mode: 'threshold', minimumPercent: 15 },
      searchCounterSwitches: true,
    };
    const summary = JSON.stringify({
      format: 'battle-plan-diagnostic-v1',
      currentBattle: { input: savedInput, actions: [] },
    });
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
    fireEvent.click(screen.getByText('Open a plan summary'));
    fireEvent.change(screen.getByLabelText('Or paste summary JSON'), {
      target: { value: summary },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Open summary' }));
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    expect(
      screen.getByRole('checkbox', {
        name: 'Search switches to counters (experimental)',
      }),
    ).toBeChecked();
    expect(screen.getByLabelText('Opponent moves considered')).toHaveValue(
      'threshold',
    );
    fireEvent.change(screen.getByLabelText('Opponent moves considered'), {
      target: { value: 'most-likely' },
    });
    expect(
      screen.queryByLabelText('Ignore moves below (%)'),
    ).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Opponent moves considered'), {
      target: { value: 'threshold' },
    });
    const threshold = screen.getByLabelText('Ignore moves below (%)');
    expect(threshold).toHaveValue(15);
    fireEvent.change(threshold, { target: { value: '101' } });
    expect(
      screen.getByRole('button', { name: 'Auto plan battle' }),
    ).toBeDisabled();
    fireEvent.change(threshold, { target: { value: '25' } });
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan battle' }));
    expect(
      TestPlannerWorker.latest.postMessage.mock.calls[0][0].opponentMoves,
    ).toEqual({
      mode: 'threshold',
      minimumPercent: 25,
    });
    unmount();
  });

  it('opens either saved line with its setup without replacing the current battle', () => {
    const savedInput: FullAutoPlanInput = {
      ...base,
      useRunAndBunAi: false,
      safety: 'any',
      beamWidth: 3,
      searchNodeBudget: 3000,
      availableItems: [],
    };
    const summary = JSON.stringify({
      format: 'battle-plan-diagnostic-v1',
      fightName: 'Saved fight',
      currentBattle: { input: savedInput, actions: [hit, end] },
      lastAutoPlan: {
        fightName: 'Saved auto fight',
        input: savedInput,
        result: {
          startingAttackerId: 'attacker',
          itemChanges: { attacker: 'Silk Scarf' },
          actions: [{ ...hit, id: 'auto-hit' }, end],
        },
      },
    });

    const onActionsChange = vi.fn();
    const { unmount } = render(
      <BattlePlanner
        {...base}
        availableMoves={[]}
        attackerMoves={[move]}
        defenderMoves={[]}
        actions={[]}
        onActionsChange={onActionsChange}
        onBack={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.change(screen.getByLabelText('Auto plan safety'), {
      target: { value: 'crit-safe' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByText('Open a plan summary'));
    fireEvent.change(screen.getByLabelText('Or paste summary JSON'), {
      target: { value: summary },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Open summary' }));
    let activePlanner = within(
      screen.getByRole('region', { name: 'Battle planner' }),
    );
    fireEvent.click(activePlanner.getByText('Share plan summary'));
    fireEvent.click(
      activePlanner.getByRole('button', { name: 'Generate summary' }),
    );
    let restored = JSON.parse(
      (activePlanner.getByLabelText('Plan summary') as HTMLTextAreaElement)
        .value,
    );
    expect(restored.fightName).toBe('Saved fight');
    expect(
      restored.currentBattle.actions.map(
        (action: BattlePlanAction) => action.id,
      ),
    ).toEqual(['hit', 'end']);
    expect(restored.currentBattle.input.searchNodeBudget).toBe(3000);
    expect(onActionsChange).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByRole('button', { name: 'Return to current battle' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    expect(screen.getByLabelText('Auto plan safety')).toHaveValue('crit-safe');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.change(screen.getByLabelText('Or paste summary JSON'), {
      target: { value: summary },
    });
    fireEvent.change(screen.getByLabelText('Line to open'), {
      target: { value: 'auto' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Open summary' }));
    activePlanner = within(
      screen.getByRole('region', { name: 'Battle planner' }),
    );
    fireEvent.click(activePlanner.getByText('Share plan summary'));
    fireEvent.click(
      activePlanner.getByRole('button', { name: 'Generate summary' }),
    );
    restored = JSON.parse(
      (activePlanner.getByLabelText('Plan summary') as HTMLTextAreaElement)
        .value,
    );
    expect(restored.fightName).toBe('Saved auto fight');
    expect(restored.currentBattle.actions[0].id).toBe('auto-hit');
    expect(restored.currentBattle.input.attackerRoster[0].combatant.item).toBe(
      'Silk Scarf',
    );
    expect(onActionsChange).not.toHaveBeenCalled();
    unmount();
  });

  it('reports an invalid summary without changing the current plan', () => {
    const onActionsChange = vi.fn();
    const { unmount } = render(
      <BattlePlanner
        {...base}
        availableMoves={[]}
        attackerMoves={[move]}
        defenderMoves={[]}
        actions={[hit]}
        onActionsChange={onActionsChange}
        onBack={() => {}}
      />,
    );
    fireEvent.click(screen.getByText('Open a plan summary'));
    fireEvent.change(screen.getByLabelText('Or paste summary JSON'), {
      target: { value: '{bad json' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Open summary' }));
    expect(screen.getByRole('alert')).toHaveTextContent('not valid JSON');
    fireEvent.change(screen.getByLabelText('Or paste summary JSON'), {
      target: {
        value: JSON.stringify({
          format: 'battle-plan-diagnostic-v1',
          currentBattle: {
            input: { ...base, useRunAndBunAi: false },
            actions: [
              {
                id: 'bad-switch',
                actor: 'attacker',
                type: 'switch',
                targetPokemonId: 'missing',
              },
            ],
          },
        }),
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Open summary' }));
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Unknown switch target',
    );
    fireEvent.change(screen.getByLabelText('Line to open'), {
      target: { value: 'auto' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Open summary' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Last auto plan');
    expect(onActionsChange).not.toHaveBeenCalled();
    unmount();
  });

  it('opens a summary from a JSON file', async () => {
    const savedInput: FullAutoPlanInput = {
      ...base,
      useRunAndBunAi: false,
    };
    const content = JSON.stringify({
      format: 'battle-plan-diagnostic-v1',
      fightName: 'File fight',
      currentBattle: { input: savedInput, actions: [hit, end] },
    });
    const file = new File([content], 'plan.json', {
      type: 'application/json',
    });
    Object.defineProperty(file, 'text', {
      value: () => Promise.resolve(content),
    });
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
    fireEvent.click(screen.getByText('Open a plan summary'));
    fireEvent.change(screen.getByLabelText('Summary JSON file'), {
      target: { files: [file] },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Open summary' }));
    await screen.findByRole('button', { name: 'Return to current battle' });
    unmount();
  });

  it('invalidates an old summary and records the actual continuation attempt', () => {
    vi.stubGlobal('Worker', TestPlannerWorker);
    const { unmount } = render(
      <BattlePlanner
        {...base}
        availableMoves={[]}
        attackerMoves={[move]}
        defenderMoves={[]}
        actions={[hit, end]}
        onActionsChange={() => {}}
        onBack={() => {}}
      />,
    );
    fireEvent.click(screen.getByText('Share plan summary'));
    fireEvent.click(screen.getByRole('button', { name: 'Generate summary' }));
    expect(screen.getByLabelText('Plan summary')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.click(screen.getByRole('button', { name: 'Plan from here' }));
    expect(screen.queryByLabelText('Plan summary')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Generate summary' }));
    expect(
      JSON.parse(
        (screen.getByLabelText('Plan summary') as HTMLTextAreaElement).value,
      ).lastAutoPlan,
    ).toMatchObject({
      status: 'running',
      input: { continuationActions: JSON.parse(JSON.stringify([hit, end])) },
    });
    const worker = TestPlannerWorker.latest;
    worker.send({ type: 'error', message: 'Search failed' });
    expect(screen.queryByLabelText('Plan summary')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Generate summary' }));
    expect(
      JSON.parse(
        (screen.getByLabelText('Plan summary') as HTMLTextAreaElement).value,
      ).lastAutoPlan,
    ).toMatchObject({
      status: 'failed',
      error: 'Search failed',
      input: { continuationActions: JSON.parse(JSON.stringify([hit, end])) },
    });
    unmount();
  });

  it('reports progress, uses the selected width and cancels without applying a result', () => {
    vi.stubGlobal('Worker', TestPlannerWorker);
    const onActionsChange = vi.fn();
    const { unmount } = render(
      <BattlePlanner
        {...base}
        availableMoves={[]}
        attackerMoves={[move]}
        defenderMoves={[]}
        actions={[]}
        onActionsChange={onActionsChange}
        onBack={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.change(screen.getByLabelText('Auto plan search width'), {
      target: { value: '1' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan battle' }));
    const worker = TestPlannerWorker.latest;
    expect(worker.postMessage.mock.calls[0][0].beamWidth).toBe(1);
    worker.send({
      type: 'progress',
      progress: {
        message: 'searching battle step 2',
        completed: 1,
        skipped: 0,
        total: 4,
      },
    });
    expect(
      screen.getByRole('progressbar', { name: 'Auto plan progress' }),
    ).toHaveAttribute('aria-valuenow', '25');
    expect(
      screen.getByText(
        /1 of 4 possible checks settled \(1 completed, 0 skipped\)/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(
      'searching battle step 2',
    );
    worker.send({
      type: 'candidate',
      plan: {
        ...buildFullAutoPlan(worker.postMessage.mock.calls[0][0]),
        safetyTierAchieved: 'any',
      },
    });
    fireEvent.click(
      screen.getByText('Provisional plan (search still running)'),
    );
    expect(screen.getByText(/Safety: Allow risk/)).toBeVisible();
    expect(screen.getAllByText('attacker uses Tackle')[0]).toBeVisible();
    expect(onActionsChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel auto plan' }));
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(
      screen.queryByText('Provisional plan (search still running)'),
    ).not.toBeInTheDocument();
    expect(worker.terminate).toHaveBeenCalledOnce();
    worker.send({
      type: 'result',
      plan: buildFullAutoPlan(worker.postMessage.mock.calls[0][0]),
    });
    expect(onActionsChange).not.toHaveBeenCalled();
    expect(screen.getByText('Auto planning cancelled.')).toBeInTheDocument();
    unmount();
  });

  it('does not apply a result after the plan changes during search', () => {
    vi.stubGlobal('Worker', TestPlannerWorker);
    const onActionsChange = vi.fn();
    const props = {
      ...base,
      availableMoves: [],
      attackerMoves: [move],
      defenderMoves: [],
      actions: [] as BattlePlanAction[],
      onActionsChange,
      onBack: () => {},
    };
    const { rerender, unmount } = render(<BattlePlanner {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan battle' }));
    const worker = TestPlannerWorker.latest;
    worker.send({
      type: 'candidate',
      plan: buildFullAutoPlan(worker.postMessage.mock.calls[0][0]),
    });
    expect(
      screen.getByText('Provisional plan (search still running)'),
    ).toBeInTheDocument();
    rerender(<BattlePlanner {...props} actions={[hit]} />);
    expect(
      screen.queryByText('Provisional plan (search still running)'),
    ).not.toBeInTheDocument();
    worker.send({
      type: 'result',
      plan: buildFullAutoPlan(worker.postMessage.mock.calls[0][0]),
    });
    expect(onActionsChange).not.toHaveBeenCalled();
    expect(screen.getByText('Plan not applied.')).toBeInTheDocument();
    unmount();
  });

  it('shows worker failures and lets the user retry', () => {
    vi.stubGlobal('Worker', TestPlannerWorker);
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
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan' }));
    fireEvent.click(screen.getByRole('button', { name: 'Auto plan battle' }));
    TestPlannerWorker.latest.send({ type: 'error', message: 'Search failed' });
    expect(screen.getByText('Search failed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Auto plan' })).toBeEnabled();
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
    expect(screen.getByText('Next fight: Next trainer')).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: 'Continue without healing' }),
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
    expect(screen.getByRole('button', { name: 'Auto plan' })).toBeEnabled();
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
    fireEvent.click(screen.getByRole('button', { name: 'Heal and continue' }));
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
