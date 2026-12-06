import {describe, expect, it, vi} from 'vitest';
import {calculateBattleRuntime, CalcRuntimeError} from 'calc-runtime';
import {legacyParityFixtures} from 'adapters/tests/legacyParity.fixtures';

describe('typed calc runtime', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9] as const)(
    'calculates Super Fang as half current HP in generation %i',
    generation => {
      const fixture = legacyParityFixtures[0].input;
      const result = calculateBattleRuntime({
        ...fixture,
        generation,
        attacker: {...fixture.attacker, generation},
        defender: {...fixture.defender, generation, currentHp: 101},
        move: {...fixture.move, generation, name: 'Super Fang', type: 'Normal'},
        field: {...fixture.field, generation},
      });

      expect(result.range()).toEqual([50, 50]);
    },
  );

  it('keeps Super Fang ineffective against Ghost types in generation 1', () => {
    const fixture = legacyParityFixtures[0].input;
    const result = calculateBattleRuntime({
      ...fixture,
      generation: 1,
      attacker: {...fixture.attacker, generation: 1},
      defender: {...fixture.defender, generation: 1, currentHp: 101},
      defenderTypes: ['Ghost'],
      move: {...fixture.move, generation: 1, name: 'Super Fang', type: 'Normal'},
      field: {...fixture.field, generation: 1},
    });

    expect(result.range()).toEqual([0, 0]);
  });

  it('deals at least 1 damage with Super Fang against a 1 HP target', () => {
    const fixture = legacyParityFixtures.find(({input}) => input.generation === 9)!.input;
    const result = calculateBattleRuntime({
      ...fixture,
      defender: {...fixture.defender, item: undefined, currentHp: 1},
      move: {...fixture.move, name: 'Super Fang', type: 'Normal'},
    });

    expect(result.range()).toEqual([1, 1]);
  });

  it('handles immune damage without logging in non-throwing mode', () => {
    const fixture = legacyParityFixtures.find(({input}) => input.generation === 9)!.input;
    const result = calculateBattleRuntime({
      ...fixture,
      defender: {...fixture.defender, item: undefined},
      defenderTypes: ['Ghost'],
      move: {...fixture.move, name: 'Tackle'},
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(result.range()).toEqual([0, 0]);
      expect(result.kochance(false)).toEqual({chance: 0, n: 0, text: ''});
      expect(result.fullDesc('%', false)).toContain('0-0');
      expect(log).not.toHaveBeenCalled();
      expect(() => result.kochance()).toThrow('damage[damage.length - 1] === 0.');
    } finally {
      log.mockRestore();
    }
  });

  it('raises a typed error for unknown species instead of returning zero damage', () => {
    const fixture = legacyParityFixtures[0].input;

    expect(() =>
      calculateBattleRuntime({
        ...fixture,
        attacker: {...fixture.attacker, species: 'Missingmon'},
      }),
    ).toThrowError(CalcRuntimeError);

    try {
      calculateBattleRuntime({
        ...fixture,
        attacker: {...fixture.attacker, species: 'Missingmon'},
      });
    } catch (error) {
      expect(error).toMatchObject({code: 'UNKNOWN_SPECIES'});
    }
  });

  it('raises a typed error for unknown moves instead of synthetic fallback damage', () => {
    const fixture = legacyParityFixtures[0].input;

    expect(() =>
      calculateBattleRuntime({
        ...fixture,
        move: {...fixture.move, name: 'Missing Move'},
      }),
    ).toThrowError(CalcRuntimeError);
  });
});
