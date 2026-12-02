import { describe, expect, it } from 'vitest';
import {
  buildBattleCalcBreakdowns,
  calculateBattleCalcResult,
} from 'adapters/battleCalc';
import { legacyParityFixtures } from 'adapters/tests/legacyParity.fixtures';
import { createMoveDraft } from 'components/combatant/moves/moveDraft';

describe('typed battle calc runtime', () => {
  it('uses a single hit for early-generation Triple Kick when selected', () => {
    const { input } = legacyParityFixtures[0];
    const breakdowns = buildBattleCalcBreakdowns({
      generation: input.generation,
      attacker: input.attacker,
      defender: input.defender,
      field: input.field,
      moves: [
        createMoveDraft('Triple Kick', { hits: 1 }),
        createMoveDraft('Triple Kick', { hits: 3 }),
      ],
    });
    expect(breakdowns[0].label).toBe('Triple Kick');
    expect(breakdowns[0].result).toBeDefined();
    expect(breakdowns[1].label).toBe('Triple Kick · 3 hits');
    expect(breakdowns[0].result?.rangeText).not.toBe(
      breakdowns[1].result?.rangeText,
    );
  });

  it('labels the actual calculated hit count rather than the draft count', () => {
    const { input } = legacyParityFixtures[3];
    const breakdowns = buildBattleCalcBreakdowns({
      generation: input.generation,
      attacker: input.attacker,
      defender: input.defender,
      field: input.field,
      moves: [
        createMoveDraft('Karate Chop', { hits: 3 }),
        createMoveDraft('Double Kick', { hits: 3 }),
        createMoveDraft('Bullet Seed', { hits: 4 }),
      ],
    });

    expect(breakdowns.map((entry) => entry.label)).toEqual([
      'Karate Chop',
      'Double Kick · 2 hits',
      'Bullet Seed · 4 hits',
    ]);
  });

  it('applies Intimidate on switch-in without requiring the ability-active toggle', () => {
    const { input } = legacyParityFixtures.find(
      ({ input: fixture }) => fixture.generation === 9,
    )!;
    const move = createMoveDraft('Tackle');
    const withoutIntimidate = calculateBattleCalcResult({
      generation: input.generation,
      attacker: input.attacker,
      defender: { ...input.defender, ability: undefined, abilityOn: false },
      field: input.field,
      move,
    });
    const withIntimidate = calculateBattleCalcResult({
      generation: input.generation,
      attacker: input.attacker,
      defender: { ...input.defender, ability: 'Intimidate', abilityOn: false },
      field: input.field,
      move,
    });

    expect(withIntimidate.range.max).toBeLessThan(withoutIntimidate.range.max);
  });

  it('recreates every representative legacy mechanic through the typed runtime', () => {
    for (const { input, expected } of legacyParityFixtures) {
      expect(
        calculateBattleCalcResult({
          generation: input.generation,
          attacker: input.attacker,
          defender: input.defender,
          field: input.field,
          move: input.move,
        }),
      ).toEqual({
        range: { min: expected.range[0], max: expected.range[1] },
        rangeText: `${expected.range[0]} - ${expected.range[1]}`,
        koText: expected.koText,
        summary: expected.summary,
      });
    }
  });

  it('skips empty move slots when building breakdown entries', () => {
    const { input } = legacyParityFixtures[0];

    const breakdowns = buildBattleCalcBreakdowns({
      generation: input.generation,
      attacker: input.attacker,
      defender: input.defender,
      field: input.field,
      moves: [
        {
          name: 'Night Shade',
          isCrit: false,
          hits: 1,
          useZ: false,
          useMax: false,
          isStellarFirstUse: false,
          timesUsed: 1,
        },
        {
          name: '   ',
          isCrit: false,
          hits: 1,
          useZ: false,
          useMax: false,
          isStellarFirstUse: false,
          timesUsed: 1,
        },
      ],
    });

    expect(breakdowns).toHaveLength(1);
    expect(breakdowns[0].label).toBe('Night Shade');
    expect(breakdowns[0].result?.summary).toContain('Night Shade');
  });

  it('derives damage frequencies and knockout chances from the current HP', () => {
    const { input } = legacyParityFixtures[0];
    const [breakdown] = buildBattleCalcBreakdowns({
      generation: input.generation,
      attacker: input.attacker,
      defender: { ...input.defender, currentHp: 90 },
      field: input.field,
      moves: [createMoveDraft('Night Shade')],
    });

    expect(breakdown.details?.allDamageRolls).toEqual([50]);
    expect(breakdown.details?.damageRollFrequency).toEqual([
      { damage: 50, count: 1 },
    ]);
    expect(breakdown.details?.koBreakdown).toEqual([
      { hits: 1, label: 'OHKO', chance: 0 },
      { hits: 2, label: '2HKO', chance: 1 },
      { hits: 3, label: '3HKO', chance: 0 },
      { hits: 4, label: '4HKO', chance: 0 },
    ]);
    expect(breakdown.details?.isCritOhko).toBe(false);
  });

  it('computes fractional knockout chances for varying damage rolls', () => {
    const { input } = legacyParityFixtures[1];
    const [breakdown] = buildBattleCalcBreakdowns({
      generation: input.generation,
      attacker: input.attacker,
      defender: { ...input.defender, currentHp: 210 },
      field: input.field,
      moves: [createMoveDraft('Judgment')],
    });

    expect(breakdown.details?.koBreakdown).toEqual([
      { hits: 1, label: 'OHKO', chance: 0.5625 },
      { hits: 2, label: '2HKO', chance: 0.4375 },
      { hits: 3, label: '3HKO', chance: 0 },
      { hits: 4, label: '4HKO', chance: 0 },
    ]);
  });

  it('applies defender type overrides to both normal and critical calculations', () => {
    const { input } = legacyParityFixtures.find(
      ({ input: fixture }) => fixture.generation === 9,
    )!;
    const options = {
      generation: input.generation,
      attacker: input.attacker,
      defender: { ...input.defender, item: undefined, currentHp: 1 },
      field: input.field,
      moves: [createMoveDraft('Tackle')],
    };
    const [immune] = buildBattleCalcBreakdowns({
      ...options,
      defenderTypes: ['Ghost'],
    });
    const [vulnerable] = buildBattleCalcBreakdowns({
      ...options,
      defenderTypes: ['Normal'],
    });

    expect(immune.result?.range.max).toBe(0);
    expect(immune.details?.isCritOhko).toBe(false);
    expect(vulnerable.result!.range.min).toBeGreaterThan(0);
    expect(vulnerable.details?.isCritOhko).toBe(true);
  });
});
