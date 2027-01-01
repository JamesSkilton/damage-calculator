import { describe, expect, it } from 'vitest';
import type { FullAutoPlanInput } from './autoPlan.types';
import type { MatchupAnalysis } from './autoPlanCandidates';
import { safeAnswersFor } from './autoPlanMatchups';
import type { BattleState } from './autoPlanState';

const analysis = (attackerMaxHp: number): MatchupAnalysis => ({
  turnsToKo: 3,
  safe: true,
  playerMovesFirst: false,
  maxDamage: 20,
  minDamage: 20,
  opponentDamage: 15,
  estimateMovesFirst: false,
  attackerMaxHp,
  defenderMaxHp: 60,
});

describe('safeAnswersFor', () => {
  it('judges an opponent that has not entered yet at its full HP', () => {
    const input = {
      safety: 'no-death',
      attackerRoster: [{ id: 'worn' }, { id: 'fresh' }],
      defenderRoster: [{ id: 'boss', combatant: { currentHp: 0 } }],
    } as unknown as FullAutoPlanInput;
    const state = {
      attackerId: 'fresh',
      hp: new Map([
        ['worn', 30],
        ['fresh', 56],
      ]),
      hpDistributions: new Map(),
      fainted: new Set<string>(),
    } as unknown as BattleState;
    const analyses = new Map([
      ['worn\u0000boss', analysis(56)],
      ['fresh\u0000boss', analysis(56)],
    ]);

    expect(safeAnswersFor(input, analyses, 'boss', state)).toEqual(['fresh']);
  });
});
