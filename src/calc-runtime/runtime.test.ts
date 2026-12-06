import {describe, expect, it, vi} from 'vitest';
import {calculateBattleRuntime, CalcRuntimeError} from 'calc-runtime';
import {legacyParityFixtures} from 'adapters/tests/legacyParity.fixtures';

describe('typed calc runtime', () => {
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
