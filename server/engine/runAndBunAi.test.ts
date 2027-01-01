import { describe, expect, it } from 'vitest';
import { chooseAiSwitchIn, predictAiGraph } from 'engine/runAndBunAi';
import { legacyParityFixtures } from 'adapters/tests/legacyParity.fixtures';

describe('predictAiGraph', () => {
  it('predicts moves at full HP even when the player has no moves', () => {
    const { input } = legacyParityFixtures.find(
      (item) => item.id === 'gen9-comet-punch',
    )!;
    const graph = predictAiGraph({
      generation: 9,
      ai: { ...input.attacker, currentHp: 0 },
      player: { ...input.defender, currentHp: 0 },
      field: input.field,
      aiHp: 0,
      playerHp: 0,
      aiMoves: ['Tackle', 'Toxic'],
      playerMoves: [],
      firstTurnOut: true,
    });

    expect(graph.unsupported).toEqual([]);
    expect(graph.moves.map((move) => move.name)).toEqual(['Tackle', 'Toxic']);
    expect(graph.moves.reduce((sum, move) => sum + move.chance, 0)).toBeCloseTo(
      1,
    );
  });

  it('calculates exact move probabilities from the battle context', () => {
    const { input } = legacyParityFixtures.find(
      (item) => item.id === 'gen9-comet-punch',
    )!;
    const graph = predictAiGraph({
      generation: 9,
      ai: input.attacker,
      player: { ...input.defender, currentHp: 0 },
      field: input.field,
      aiHp: input.attacker.currentHp || 100,
      playerHp: 0,
      aiMoves: ['Spark', 'Bug Bite', 'Vise Grip'],
      playerMoves: ['Tackle'],
      firstTurnOut: false,
    });

    expect(graph.unsupported).toEqual([]);
    expect(graph.moves[0]).toMatchObject({ name: 'Vise Grip', chance: 1 });
  });

  it('explains when Berry history makes a move unsupported', () => {
    const { input } = legacyParityFixtures.find(
      (item) => item.id === 'gen9-comet-punch',
    )!;
    const graph = predictAiGraph({
      generation: 9,
      ai: input.attacker,
      player: input.defender,
      field: input.field,
      aiHp: 100,
      playerHp: 100,
      aiMoves: ['Belch', 'Tackle'],
      playerMoves: ['Tackle'],
      firstTurnOut: true,
      aiBerryEaten: 'maybe',
    });

    expect(graph).toEqual({
      moves: [],
      unsupported: ['Belch: Berry may have been eaten'],
    });
  });

  it('uses the player types when predicting poison moves', () => {
    const { input } = legacyParityFixtures.find(
      (item) => item.id === 'gen9-comet-punch',
    )!;
    const graph = predictAiGraph({
      generation: 9,
      ai: input.attacker,
      player: { ...input.defender, types: ['Steel'] },
      field: input.field,
      aiHp: 100,
      playerHp: 100,
      aiMoves: ['Toxic', 'Tackle'],
      playerMoves: ['Tackle'],
      firstTurnOut: true,
    });

    expect(graph.unsupported).toEqual([]);
    expect(graph.moves.find((move) => move.name === 'Toxic')?.chance).toBe(0);
    expect(graph.moves[0].name).toBe('Tackle');
  });

  it('updates move probabilities when a cached matchup changes item or HP', () => {
    const { input } = legacyParityFixtures.find(
      (item) => item.id === 'gen9-comet-punch',
    )!;
    const base = {
      generation: 9 as const,
      ai: input.attacker,
      player: input.defender,
      field: input.field,
      aiHp: 100,
      playerHp: 100,
      aiMoves: ['Toxic', 'Tackle'],
      playerMoves: ['Tackle'],
      firstTurnOut: true,
    };
    const tackleChance = (item: string | undefined, playerHp: number) =>
      predictAiGraph(
        { ...base, ai: { ...base.ai, item }, playerHp },
        { cacheDamageBreakdowns: true },
      ).moves.find((move) => move.name === 'Tackle')!.chance;

    expect(tackleChance(undefined, 100)).toBeCloseTo(0.9);
    expect(tackleChance('Silk Scarf', 100)).toBe(1);
    expect(tackleChance(undefined, 200)).toBeCloseTo(0.6);
    expect(tackleChance(undefined, 100)).toBeCloseTo(0.9);
  });
});

describe('chooseAiSwitchIn', () => {
  it('uses the candidate max HP when an imported bench Pokémon has zero current HP', () => {
    const fixture = legacyParityFixtures.find(
      (item) => item.id === 'gen2-night-shade',
    )!;
    const candidate = { ...fixture.input.defender, currentHp: 0 };
    const [choice] = chooseAiSwitchIn({
      generation: fixture.input.generation,
      player: fixture.input.attacker,
      playerHp: fixture.input.attacker.currentHp,
      playerMoves: ['Night Shade'],
      field: fixture.input.field,
      candidates: [{ id: 'candidate', combatant: candidate, moves: [] }],
    });

    expect(choice.reason).toContain('it survives');
    expect(choice.reason).toContain('of its 279 HP');
  });
});
