import { describe, expect, it } from 'vitest';
import type { BattlePlanAction, BattlePlanInput } from 'domain/battlePlan';
import { camperGavi } from '../../../src/test-fixtures/camperGavi';
import { buildBattlePlanResults } from '../battlePlan';
import { createBattlePlanResultSimulator } from './battlePlanSimulation';

describe('incremental battle simulation', () => {
  it('matches a fresh simulation when a line grows, branches and switches', () => {
    const attacker = camperGavi.attackerRoster[0];
    const defender = camperGavi.defenderRoster[0];
    const input: BattlePlanInput = {
      ...camperGavi,
      attacker: attacker.combatant,
      defender: defender.combatant,
      attackerRoster: camperGavi.attackerRoster.slice(0, 2),
      defenderRoster: camperGavi.defenderRoster.slice(0, 2),
      actions: [],
    };
    const setup: BattlePlanAction = {
      id: 'setup',
      actor: 'attacker',
      type: 'state',
      hp: 30,
      status: 'brn',
      boosts: { def: 1 },
    };
    const hit: BattlePlanAction = {
      id: 'hit',
      actor: 'defender',
      type: 'move',
      move: defender.moves[0],
    };
    const end: BattlePlanAction = {
      id: 'end',
      actor: 'attacker',
      type: 'end-turn',
    };
    const switchAction: BattlePlanAction = {
      id: 'switch',
      actor: 'attacker',
      type: 'switch',
      targetPokemonId: camperGavi.attackerRoster[1].id,
    };
    const alternate: BattlePlanAction = {
      id: 'alternate',
      actor: 'attacker',
      type: 'move',
      move: attacker.moves[0],
    };
    const simulate = createBattlePlanResultSimulator(input);
    const earlier = simulate([setup, hit]);
    const savedEarlier = structuredClone(earlier);
    for (const actions of [
      [setup],
      [setup, hit],
      [setup, hit, end],
      [setup, hit, end, switchAction],
      [setup, hit, alternate],
      [setup, hit],
    ]) {
      expect(simulate(actions)).toEqual(
        buildBattlePlanResults({ ...input, actions }),
      );
    }
    expect(earlier).toEqual(savedEarlier);
  });
});
