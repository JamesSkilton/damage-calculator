import { describe, expect, it } from 'vitest';
import {
  buildAutoPlan,
  buildFullAutoPlan,
  type AutoPlanInput,
} from './autoPlan';
import { buildBattlePlanResults } from './battlePlan';
import { createBattleFieldDraft } from '../components/combatant/shared/battleFieldDraft';
import { createTeamDraft } from '../components/combatant/shared/combatantDraft';
import type { BattlePlanMove, BattlePlanRosterEntry } from 'domain/battlePlan';

const move = (name: string): BattlePlanMove => ({
  name,
  isCrit: false,
  hits: 1,
  isStellarFirstUse: false,
  timesUsed: 1,
});

function createInput(
  attackerMoves: string[],
  defenderMoves: string[],
  overrides: Partial<AutoPlanInput['defender']> = {},
): AutoPlanInput {
  const team = createTeamDraft(9);
  const attacker = { ...team.attacker, moves: attackerMoves };
  const defender = { ...team.defender, ...overrides, moves: defenderMoves };
  const entry = (
    id: string,
    combatant: typeof attacker,
    moves: string[],
  ): BattlePlanRosterEntry => ({
    id,
    label: combatant.name,
    source: 'current',
    combatant,
    moves: moves.map(move),
  });
  return {
    generation: 9,
    attacker,
    defender,
    field: createBattleFieldDraft(9),
    attackerRoster: [entry('a', attacker, attackerMoves)],
    defenderRoster: [entry('d', defender, defenderMoves)],
    attackerRosterId: 'a',
    defenderRosterId: 'd',
    attackerMoves: attackerMoves.map(move),
    defenderMoves: defenderMoves.map(move),
    useRunAndBunAi: false,
  };
}

describe('buildAutoPlan', () => {
  it('assumes opposing crits in crit-safe mode', () => {
    const input = createInput(['Thunderbolt'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const defenderCrits = (safety: 'any' | 'crit-safe') =>
      buildAutoPlan({ ...input, safety }).actions.flatMap((action) =>
        action.type === 'move' && action.actor === 'defender'
          ? [action.move.isCrit]
          : [],
      );

    expect(defenderCrits('any')).not.toContain(true);
    expect(defenderCrits('crit-safe')).toContain(true);
  });

  it('keeps the knocked-out side’s action slot in the KO turn', () => {
    const plan = buildAutoPlan(
      createInput(['Thunderbolt'], ['Tackle'], {
        species: 'Magikarp',
        types: ['Water'],
        ability: 'Swift Swim',
      }),
    );
    const moves = plan.actions.filter((action) => action.type === 'move');

    expect(plan.outcome).not.toBe('no-ko');
    expect(moves.map((action) => action.actor).sort()).toEqual([
      'attacker',
      'defender',
    ]);
  });

  it("only plans Fake Out on the attacker's first turn out", () => {
    const input = createInput(['Fake Out'], ['Tackle']);
    const chooseAttackerMoves = (attackerFirstTurnOut: boolean) =>
      buildAutoPlan({
        ...input,
        attackerFirstTurnOut,
      }).actions.flatMap((action) =>
        action.type === 'move' && action.actor === 'attacker'
          ? [action.move.name]
          : [],
      );

    expect(chooseAttackerMoves(true)).toContain('Fake Out');
    expect(chooseAttackerMoves(false)).not.toContain('Fake Out');
  });

  it("only considers Fake Out on the defender's first turn out", () => {
    const input = createInput(['Tackle'], ['Fake Out', 'Tackle']);
    const chooseDefenderMoves = (
      defenderFirstTurnOut: boolean,
      useRunAndBunAi: boolean,
    ) =>
      buildAutoPlan({
        ...input,
        useRunAndBunAi,
        defenderFirstTurnOut,
      }).actions.flatMap((action) =>
        action.type === 'move' && action.actor === 'defender'
          ? [action.move.name]
          : [],
      );

    for (const useRunAndBunAi of [true, false]) {
      expect(chooseDefenderMoves(true, useRunAndBunAi)).toContain('Fake Out');
      expect(chooseDefenderMoves(false, useRunAndBunAi)).not.toContain(
        'Fake Out',
      );
    }
  });

  it('plans a line that ends with the defender knocked out', () => {
    const plan = buildAutoPlan(
      createInput(['Thunderbolt', 'Quick Attack'], ['Tackle'], {
        species: 'Magikarp',
        types: ['Water'],
        ability: 'Swift Swim',
      }),
    );

    expect(plan.actions.length).toBeGreaterThan(0);
    expect(plan.outcome).not.toBe('no-ko');
    expect(
      plan.actions.some(
        (action) =>
          action.type === 'move' &&
          action.actor === 'attacker' &&
          action.move.name,
      ),
    ).toBe(true);
  });

  it('keeps a Choice item on a single move', () => {
    const input = createInput(
      ['Thunderbolt', 'Quick Attack', 'Iron Tail'],
      ['Tackle'],
      { species: 'Blissey', types: ['Normal'], ability: 'Natural Cure' },
    );
    const plan = buildAutoPlan({
      ...input,
      attacker: { ...input.attacker, item: 'Choice Specs' },
      availableItems: [],
    });
    const used = plan.actions.flatMap((action) =>
      action.type === 'move' && action.actor === 'attacker'
        ? [action.move.name]
        : [],
    );

    expect(plan.attackerItem).toBe('Choice Specs');
    expect(used.length).toBeGreaterThan(1);
    expect(new Set(used).size).toBe(1);
  });

  it('returns an empty plan when there are no damaging moves', () => {
    const plan = buildAutoPlan(createInput(['Growl'], ['Tackle']));

    expect(plan.actions).toEqual([]);
  });

  it('plans setup moves without calculation errors', () => {
    const input = createInput(['Swords Dance', 'Quick Attack'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const plan = buildAutoPlan(input);
    const results = buildBattlePlanResults({
      generation: 9,
      attacker: input.attacker,
      defender: input.defender,
      field: input.field,
      actions: plan.actions,
      attackerRoster: input.attackerRoster,
      defenderRoster: input.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
    });

    expect(plan.actions.length).toBeGreaterThan(0);
    expect(results.some((step) => step.error)).toBe(false);
  });

  it('only tries items from the bag when one is supplied', () => {
    const input = createInput(['Thunderbolt'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const plan = buildAutoPlan({
      ...input,
      attacker: { ...input.attacker, item: undefined },
      availableItems: [{ name: 'Leftovers', quantity: 1 }],
    });

    expect([undefined, 'Leftovers']).toContain(plan.attackerItem);
  });

  it('considers owned healing berries and excludes items without stock', () => {
    const input = createInput(['Tackle'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
      level: 10,
      item: undefined,
    });
    const attacker = {
      ...input.attacker,
      item: undefined,
      level: 10,
      currentHp: 10,
    };
    const plan = (quantity: number) =>
      buildFullAutoPlan({
        generation: 9,
        field: input.field,
        attackerRoster: [{ ...input.attackerRoster[0], combatant: attacker }],
        defenderRoster: input.defenderRoster,
        attackerRosterId: 'a',
        defenderRosterId: 'd',
        useRunAndBunAi: false,
        availableItems: [{ name: 'oran berry', quantity }],
      });

    expect(plan(1).itemChanges).toEqual({ a: 'Oran Berry' });
    expect(plan(0).itemChanges).toEqual({});
    expect(
      buildAutoPlan({
        ...input,
        attacker,
        attackerRoster: [{ ...input.attackerRoster[0], combatant: attacker }],
        availableItems: [{ name: 'Oran Berry', quantity: 1 }],
      }).attackerItem,
    ).toBe('Oran Berry');
    const sharedStock = buildFullAutoPlan({
      generation: 9,
      field: input.field,
      attackerRoster: [
        { ...input.attackerRoster[0], combatant: attacker },
        { ...input.attackerRoster[0], id: 'b', combatant: attacker },
      ],
      defenderRoster: input.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
      availableItems: [{ name: 'Oran Berry', quantity: 1 }],
    });
    expect(Object.values(sharedStock.itemChanges)).toEqual(['Oran Berry']);
  });

  it('considers owned passive items outside the generic shortlist', () => {
    const input = createInput(['Tackle'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
      level: 10,
      item: undefined,
    });
    const attacker = {
      ...input.attacker,
      species: 'Bulbasaur',
      types: ['Grass', 'Poison'] as const,
      ability: 'Overgrow',
      item: undefined,
      level: 10,
      currentHp: 20,
    };
    const plan = buildFullAutoPlan({
      generation: 9,
      field: input.field,
      attackerRoster: [{ ...input.attackerRoster[0], combatant: attacker }],
      defenderRoster: input.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
      availableItems: [{ name: 'Black Sludge', quantity: 1 }],
    });

    expect(plan.itemChanges).toEqual({ a: 'Black Sludge' });
  });
});

describe('buildFullAutoPlan', () => {
  it('leads with the best matchup instead of switching on turn 1', () => {
    const weak = createInput(['Growl'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const strong = createInput(['Thunderbolt'], ['Tackle']);
    const plan = buildFullAutoPlan({
      generation: 9,
      field: weak.field,
      attackerRoster: [
        weak.attackerRoster[0],
        { ...strong.attackerRoster[0], id: 'b' },
      ],
      defenderRoster: weak.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
    });

    expect(plan.startingAttackerId).toBe('b');
    expect(
      plan.actions.some(
        (action) => action.type === 'switch' && action.actor === 'attacker',
      ),
    ).toBe(false);
  });

  it('uses carried party condition and keeps a living lead', () => {
    const weak = createInput(['Thunderbolt'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const strong = createInput(['Thunderbolt'], ['Tackle']);
    const attackerRoster = [
      weak.attackerRoster[0],
      { ...strong.attackerRoster[0], id: 'b' },
    ];
    const initialPartyState = {
      a: {
        hp: { min: 20, max: 20 },
        item: weak.attacker.item,
        itemState: 'held' as const,
      },
      b: {
        hp: { min: 30, max: 30 },
        item: strong.attacker.item,
        itemState: 'held' as const,
      },
    };
    const plan = buildFullAutoPlan({
      generation: 9,
      field: weak.field,
      attackerRoster,
      defenderRoster: weak.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      initialPartyState,
      lockStartingAttacker: true,
      useRunAndBunAi: false,
    });

    expect(plan.startingAttackerId).toBe('a');
    expect(plan.itemChanges).toEqual({});
    expect(plan.actions.length).toBeGreaterThan(0);
    const results = buildBattlePlanResults({
      generation: 9,
      attacker: weak.attacker,
      defender: weak.defender,
      field: weak.field,
      actions: plan.actions,
      attackerRoster,
      defenderRoster: weak.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      initialPartyState,
    });
    expect(results[0].attackerHp.max).toBeLessThanOrEqual(20);
  });

  it('uses box Pokémon only when the carried party has room', () => {
    const weak = createInput(['Tackle'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const strong = createInput(['Thunderbolt'], ['Tackle']);
    const planWithPartySize = (partySize: number) => {
      const party = Array.from({ length: partySize }, (_, index) => ({
        ...weak.attackerRoster[0],
        id: `party-${index}`,
        source: 'party',
      }));
      const attackerRoster = [
        ...party,
        { ...strong.attackerRoster[0], id: 'box', source: 'box' },
      ];
      const initialPartyState = Object.fromEntries(
        party.map((entry) => [
          entry.id,
          {
            hp: { min: 31, max: 31 },
            maxHp: 31,
            item: weak.attacker.item,
            itemState: 'held' as const,
          },
        ]),
      );
      return buildFullAutoPlan({
        generation: 9,
        field: weak.field,
        attackerRoster,
        defenderRoster: weak.defenderRoster,
        attackerRosterId: 'party-0',
        defenderRosterId: 'd',
        initialPartyState,
        lockStartingAttacker: true,
        useRunAndBunAi: false,
      });
    };

    expect(
      planWithPartySize(5).actions.some(
        (action) =>
          action.type === 'switch' &&
          action.actor === 'attacker' &&
          action.targetPokemonId === 'box',
      ),
    ).toBe(true);
    expect(
      planWithPartySize(6).actions.some(
        (action) =>
          action.type === 'switch' &&
          action.actor === 'attacker' &&
          action.targetPokemonId === 'box',
      ),
    ).toBe(false);
  });

  it('beats every opponent, sending in the next one after each KO', () => {
    const first = createInput(['Thunderbolt'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const second = createInput(['Thunderbolt'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const plan = buildFullAutoPlan({
      generation: 9,
      field: first.field,
      attackerRoster: first.attackerRoster,
      defenderRoster: [
        first.defenderRoster[0],
        { ...second.defenderRoster[0], id: 'd2' },
      ],
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
    });
    const switches = plan.actions.filter(
      (action) => action.type === 'switch' && action.actor === 'defender',
    );

    expect(plan.outcome).not.toBe('no-ko');
    expect(switches).toHaveLength(1);
  });

  it('hands out owned items across the party, never ones it lacks', () => {
    const input = createInput(['Thunderbolt'], ['Tackle'], {
      species: 'Blissey',
      types: ['Normal'],
      ability: 'Natural Cure',
      item: undefined,
    });
    const attacker = { ...input.attacker, item: undefined };
    const plan = buildFullAutoPlan({
      generation: 9,
      field: input.field,
      attackerRoster: [{ ...input.attackerRoster[0], combatant: attacker }],
      defenderRoster: input.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
      availableItems: [{ name: 'Choice Specs', quantity: 1 }],
    });

    expect(plan.itemChanges).toEqual({ a: 'Choice Specs' });
  });
});
