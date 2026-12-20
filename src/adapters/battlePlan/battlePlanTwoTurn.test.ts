import { describe, expect, it } from 'vitest';
import type { BattlePlanAction, BattlePlanMove } from 'domain/battlePlan';
import { buildBattlePlanResults } from '../battlePlan';
import { createTeamDraft } from '../../components/combatant/shared/combatantDraft';
import { createBattleFieldDraft } from '../../components/combatant/shared/battleFieldDraft';

const move = (name: string): BattlePlanMove => ({
  name,
  isCrit: false,
  hits: 1,
  isStellarFirstUse: false,
  timesUsed: 1,
});
const act = (
  id: string,
  actor: 'attacker' | 'defender',
  name: string,
): BattlePlanAction => ({
  id,
  actor,
  type: 'move',
  move: move(name),
});
const end: BattlePlanAction = {
  id: 'end',
  actor: 'attacker',
  type: 'end-turn',
};
const team = createTeamDraft(9);
const base = {
  generation: 9 as const,
  attacker: { ...team.attacker, item: undefined },
  defender: {
    ...team.defender,
    species: 'Snorlax',
    types: ['Normal'] as ['Normal'],
    ability: 'Immunity',
    item: undefined,
  },
  field: createBattleFieldDraft(9),
};

describe('two-turn battle moves', () => {
  it('avoids the slower opponent on the charging turn, then hits on the next turn', () => {
    const steps = buildBattlePlanResults({
      ...base,
      actions: [
        act('fly', 'attacker', 'Fly'),
        act('hit1', 'defender', 'Tackle'),
        end,
        act('fly2', 'attacker', 'Fly'),
        act('hit2', 'defender', 'Tackle'),
      ],
    });
    expect(steps.map((step) => step.error)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(steps[0].movePhase).toBe('charging');
    expect(steps[1].movePhase).toBe('missed');
    expect(steps[1].damage.max).toBe(0);
    expect(steps[3].damage.min).toBeGreaterThan(0);
    expect(steps[4].damage.min).toBeGreaterThan(0);
  });

  it('takes the faster opponent attack first and avoids the next attack', () => {
    const steps = buildBattlePlanResults({
      ...base,
      actions: [
        act('hit1', 'defender', 'Tackle'),
        act('dig', 'attacker', 'Dig'),
        end,
        act('hit2', 'defender', 'Tackle'),
        act('dig2', 'attacker', 'Dig'),
      ],
    });
    expect(steps[0].damage.min).toBeGreaterThan(0);
    expect(steps[1].movePhase).toBe('charging');
    expect(steps[3].movePhase).toBe('missed');
    expect(steps[4].damage.min).toBeGreaterThan(0);
  });

  it('keeps Solar Beam vulnerable while charging and attacks immediately in sun or with Power Herb', () => {
    const actions = [
      act('solar', 'attacker', 'Solar Beam'),
      act('hit', 'defender', 'Tackle'),
    ];
    const normal = buildBattlePlanResults({ ...base, actions });
    expect(normal[0].movePhase).toBe('charging');
    expect(normal[1].damage.min).toBeGreaterThan(0);
    const sunny = buildBattlePlanResults({
      ...base,
      field: { ...base.field, weather: 'Sun' },
      actions,
    });
    expect(sunny[0].movePhase).toBeUndefined();
    expect(sunny[0].damage.min).toBeGreaterThan(0);
    const herb = buildBattlePlanResults({
      ...base,
      attacker: { ...base.attacker, item: 'Power Herb' },
      actions,
    });
    expect(herb[0].damage.min).toBeGreaterThan(0);
    expect(herb[0].items['initial-attacker']).toBe('consumed');
  });

  it('rejects a different move while charging', () => {
    const steps = buildBattlePlanResults({
      ...base,
      actions: [
        act('fly', 'attacker', 'Fly'),
        end,
        act('wrong', 'attacker', 'Tackle'),
      ],
    });
    expect(steps[2].error).toContain('must finish Fly');
  });

  it('allows Earthquake to hit a digging target with doubled base power', () => {
    const steps = buildBattlePlanResults({
      ...base,
      actions: [
        act('dig', 'attacker', 'Dig'),
        act('quake', 'defender', 'Earthquake'),
      ],
    });
    const expected = buildBattlePlanResults({
      ...base,
      field: { ...base.field, moveBasePowers: { earthquake: 200 } },
      actions: [act('quake', 'defender', 'Earthquake')],
    });
    expect(steps[1].error).toBeUndefined();
    expect(steps[1].damage).toEqual(expected[0].damage);
    expect(steps[1].damageBasePower).toBe(200);
  });

  it('applies charge and release boosts without making Geomancy invulnerable', () => {
    const steps = buildBattlePlanResults({
      ...base,
      actions: [
        act('geo', 'attacker', 'Geomancy'),
        act('hit', 'defender', 'Tackle'),
        end,
        act('geo2', 'attacker', 'Geomancy'),
      ],
    });
    expect(steps[0].movePhase).toBe('charging');
    expect(steps[1].damage.min).toBeGreaterThan(0);
    expect(steps[3].boosts['initial-attacker']).toMatchObject({
      spa: 2,
      spd: 2,
      spe: 2,
    });
  });

  it('allows No Guard attacks and self-targeted status moves against a flying target', () => {
    const steps = buildBattlePlanResults({
      ...base,
      defender: { ...base.defender, ability: 'No Guard' },
      actions: [
        act('fly', 'attacker', 'Fly'),
        act('hit', 'defender', 'Tackle'),
      ],
    });
    expect(steps[1].damage.min).toBeGreaterThan(0);
    const status = buildBattlePlanResults({
      ...base,
      actions: [
        act('fly', 'attacker', 'Fly'),
        act('boost', 'defender', 'Swords Dance'),
      ],
    });
    expect(status[1].movePhase).not.toBe('missed');
  });

  it('fails to start Fly under Gravity', () => {
    const steps = buildBattlePlanResults({
      ...base,
      field: { ...base.field, isGravity: true },
      actions: [act('fly', 'attacker', 'Fly')],
    });
    expect(steps[0].chargingMoves['initial-attacker']).toBeUndefined();
    expect(steps[0].damage.max).toBe(0);
    expect(steps[0].itemEvents?.join(' ')).toContain('Gravity');
  });
});
