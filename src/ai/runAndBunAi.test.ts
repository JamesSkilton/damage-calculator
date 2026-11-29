import { describe, expect, it } from 'vitest';
import { rankSwitchIns } from './runAndBunAi';

describe('rankSwitchIns', () => {
  it('ranks candidates by switch-in score', () => {
    const order = rankSwitchIns(
      [
        {
          id: 'weak',
          hp: 50,
          faster: true,
          maxDamageDealt: 10,
          maxDamageTaken: 90,
        },
        {
          id: 'tank',
          hp: 100,
          faster: false,
          maxDamageDealt: 100,
          maxDamageTaken: 40,
        },
        {
          id: 'sweeper',
          hp: 50,
          faster: true,
          maxDamageDealt: 100,
          maxDamageTaken: 90,
        },
      ],
      100,
    );
    expect(order.map((entry) => entry.id)).toEqual(['sweeper', 'tank', 'weak']);
    expect(order[0].reason).toContain('outspeeds');
  });

  it('keeps party order when candidates have the same score', () => {
    const order = rankSwitchIns(
      [
        {
          id: 'first',
          hp: 100,
          faster: false,
          maxDamageDealt: 60,
          maxDamageTaken: 50,
        },
        {
          id: 'second',
          hp: 100,
          faster: false,
          maxDamageDealt: 90,
          maxDamageTaken: 10,
        },
      ],
      100,
    );

    expect(order.map((entry) => entry.id)).toEqual(['first', 'second']);
  });

  it('applies the Ditto and eligible Wynaut/Wobbuffet bonuses', () => {
    const order = rankSwitchIns(
      [
        {
          id: 'ordinary',
          hp: 100,
          faster: false,
          maxDamageDealt: 20,
          maxDamageTaken: 20,
        },
        {
          id: 'ditto',
          species: 'Ditto',
          hp: 100,
          faster: false,
          maxDamageDealt: 0,
          maxDamageTaken: 100,
        },
        {
          id: 'wobbuffet',
          species: 'Wobbuffet',
          hp: 100,
          faster: true,
          maxDamageDealt: 0,
          maxDamageTaken: 99,
        },
      ],
      100,
    );

    expect(order.map((entry) => entry.id)).toEqual([
      'ditto',
      'wobbuffet',
      'ordinary',
    ]);
  });
});
