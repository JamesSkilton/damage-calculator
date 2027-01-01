import { describe, expect, it } from 'vitest';
import { buildBattleCalcBreakdowns } from 'engine/battleCalc';
import { cachedBattleCalcBreakdowns } from 'engine/battleCalcCache';
import { createBattleFieldDraft } from 'components/combatant/shared/battleFieldDraft';
import { createTeamDraft } from 'components/combatant/shared/combatantDraft';

describe('cachedBattleCalcBreakdowns', () => {
  const team = createTeamDraft(9);
  const input = (currentHp: number) => ({
    generation: 9 as const,
    attacker: team.attacker,
    defender: { ...team.defender, currentHp },
    field: createBattleFieldDraft(9),
    moves: [{ name: 'Tackle', timesUsed: 1 }],
  });

  it('matches an uncached calculation and reuses identical inputs', () => {
    const first = cachedBattleCalcBreakdowns(input(10) as never);
    expect(first).toEqual(buildBattleCalcBreakdowns(input(10) as never));
    expect(cachedBattleCalcBreakdowns(input(10) as never)).toBe(first);
  });

  it('shares results between equal inputs built as separate objects', () => {
    const first = cachedBattleCalcBreakdowns(input(30) as never);
    const rebuilt = input(30);
    rebuilt.attacker = { ...rebuilt.attacker };
    rebuilt.moves = rebuilt.moves.map((move) => ({ ...move }));
    expect(cachedBattleCalcBreakdowns(rebuilt as never)).toBe(first);
  });

  it('does not reuse results across different inputs', () => {
    const low = cachedBattleCalcBreakdowns(input(1) as never);
    const high = cachedBattleCalcBreakdowns(input(200) as never);
    expect(high).not.toBe(low);
    expect(high).toEqual(buildBattleCalcBreakdowns(input(200) as never));
  });
});
