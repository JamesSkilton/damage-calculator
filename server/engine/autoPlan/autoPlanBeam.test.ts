import { expect, it } from 'vitest';
import { camperGavi } from '../../../src/test-fixtures/camperGavi';
import {
  createBattleStateRetainer,
  createBattleStateScorer,
} from './autoPlanBeam';
import { analyzeMatchups, safeAnswersFor } from './autoPlanMatchups';
import { createInitialBattleState } from './autoPlanState';
import type { FullAutoPlanInput } from './autoPlan.types';

function matchupInput(): FullAutoPlanInput {
  const attacker = camperGavi.attackerRoster[1];
  const defender = camperGavi.defenderRoster[0];
  return {
    ...camperGavi,
    attackerRoster: Array.from({ length: 7 }, (_, index) => ({
      ...attacker,
      id: `player-${index}`,
      combatant: {
        ...attacker.combatant,
        name: 'Pikachu',
        species: 'Pikachu',
        types: ['Electric'],
        level: 100,
        item: undefined,
        moves: ['Thunderbolt'],
      },
      moves: [{ ...attacker.moves[0], name: 'Thunderbolt' }],
    })),
    defenderRoster: [
      {
        ...defender,
        combatant: {
          ...defender.combatant,
          name: 'Magikarp',
          species: 'Magikarp',
          types: ['Water'],
          level: 10,
          item: undefined,
          moves: ['Quick Attack'],
        },
        moves: [{ ...defender.moves[0], name: 'Quick Attack' }],
      },
    ],
    attackerRosterId: 'player-0',
    defenderRosterId: defender.id,
    safety: 'no-death',
  };
}

function scorerFor(
  input: FullAutoPlanInput,
  carriedPartyIds = new Set<string>(),
  allowPartyAdditions = true,
) {
  const { matchupAnalyses } = analyzeMatchups(input, []);
  const scorer = createBattleStateScorer({
    beamWidth: 3,
    input,
    matchupAnalyses,
    safeAnswersFor: (defenderId, state) =>
      safeAnswersFor(input, matchupAnalyses, defenderId, state),
    carriedPartyIds,
    allowPartyAdditions,
  });
  return { ...scorer, matchupAnalyses };
}

it('preserves primary and backup answers without charging for every extra counter', () => {
  const input = matchupInput();
  const scorer = scorerFor(input);
  const initial = createInitialBattleState(input, 'player-0', new Map());
  const damagedExtra = { ...initial, hp: new Map([['player-2', 1]]) };
  const noBackup = {
    ...initial,
    hp: new Map(
      Array.from({ length: 6 }, (_, index) => [`player-${index + 1}`, 1]),
    ),
  };
  const noAnswer = {
    ...noBackup,
    hp: new Map([...noBackup.hp, ['player-0', 1]]),
  };
  const originalCoverage = scorer.describeState(initial);
  const extraCoverage = scorer.describeState(damagedExtra);
  expect(originalCoverage.counterCoverage).toEqual(
    extraCoverage.counterCoverage,
  );
  expect(scorer.compareStates(initial, damagedExtra)).toBe(0);
  expect(originalCoverage.cost.missingBackups).toBe(0);
  expect(extraCoverage.cost.missingBackups).toBe(0);
  expect(scorer.describeState(noBackup).cost.missingBackups).toBe(1);
  expect(scorer.describeState(noAnswer).cost.uncoveredOpponents).toBe(1);
  expect(scorer.compareStates(initial, noBackup)).toBeLessThan(0);
  expect(scorer.compareStates(noBackup, noAnswer)).toBeLessThan(0);

  const defeated = {
    ...noAnswer,
    fainted: new Set([input.defenderRosterId]),
  };
  expect(scorer.describeState(defeated).counterCoverage).toEqual([]);
  expect(scorer.describeState(defeated).cost.uncoveredOpponents).toBe(0);
});

it('only counts a box counter when there is an available party slot', () => {
  const base = matchupInput();
  const input: FullAutoPlanInput = {
    ...base,
    attackerRoster: base.attackerRoster.map((entry, index) =>
      index === 6
        ? entry
        : {
            ...entry,
            combatant: {
              ...entry.combatant,
              name: 'Magikarp',
              species: 'Magikarp',
              types: ['Water'],
              level: 10,
              moves: ['Splash'],
            },
            moves: [{ ...entry.moves[0], name: 'Splash' }],
          },
    ),
  };
  const initial = createInitialBattleState(input, 'player-0', new Map());
  const five = new Set(
    input.attackerRoster.slice(0, 5).map((entry) => entry.id),
  );
  const six = new Set(
    input.attackerRoster.slice(0, 6).map((entry) => entry.id),
  );
  const withSlot = scorerFor(input, five).describeState(initial);
  const full = scorerFor(input, six).describeState(initial);
  const locked = scorerFor(input, five, false).describeState(initial);
  const faintedPartyMember = scorerFor(input, six).describeState({
    ...initial,
    fainted: new Set(['player-1']),
  });
  expect(withSlot.estimatedPartyIds).toContain('player-6');
  expect(withSlot.cost.uncoveredOpponents).toBe(0);
  expect(full.estimatedPartyIds).not.toContain('player-6');
  expect(full.cost.uncoveredOpponents).toBe(1);
  expect(locked.cost.uncoveredOpponents).toBe(1);
  expect(faintedPartyMember.estimatedPartyIds).not.toContain('player-6');
  expect(faintedPartyMember.cost.uncoveredOpponents).toBe(1);
});

it('does not fill the same final party slot with different counters for different opponents', () => {
  const base = matchupInput();
  const input: FullAutoPlanInput = {
    ...base,
    attackerRoster: base.attackerRoster.map((entry, index) => {
      if (index === 5) return entry;
      if (index === 6) {
        return {
          ...entry,
          combatant: {
            ...entry.combatant,
            name: 'Dugtrio',
            species: 'Dugtrio',
            types: ['Ground'],
            moves: ['Earthquake'],
          },
          moves: [{ ...entry.moves[0], name: 'Earthquake' }],
        };
      }
      return {
        ...entry,
        combatant: {
          ...entry.combatant,
          name: 'Magikarp',
          species: 'Magikarp',
          types: ['Water'],
          level: 10,
          moves: ['Splash'],
        },
        moves: [{ ...entry.moves[0], name: 'Splash' }],
      };
    }),
    defenderRoster: [
      {
        ...base.defenderRoster[0],
        combatant: {
          ...base.defenderRoster[0].combatant,
          name: 'Gyarados',
          species: 'Gyarados',
          types: ['Water', 'Flying'],
        },
      },
      {
        ...base.defenderRoster[0],
        id: 'ground-opponent',
        combatant: {
          ...base.defenderRoster[0].combatant,
          name: 'Diglett',
          species: 'Diglett',
          types: ['Ground'],
        },
      },
    ],
  };
  const state = createInitialBattleState(input, 'player-0', new Map());
  const four = new Set(
    input.attackerRoster.slice(0, 4).map((entry) => entry.id),
  );
  const five = new Set(
    input.attackerRoster.slice(0, 5).map((entry) => entry.id),
  );
  const twoSlots = scorerFor(input, four).describeState(state);
  const oneSlot = scorerFor(input, five).describeState(state);
  expect(twoSlots.cost.uncoveredOpponents).toBe(0);
  expect(twoSlots.estimatedPartyIds).toEqual(
    expect.arrayContaining(['player-5', 'player-6']),
  );
  expect(oneSlot.cost.uncoveredOpponents).toBe(1);
  expect(oneSlot.estimatedPartyIds).toHaveLength(6);
});

it('preserves comparable strict-safety alternates instead of dominance pruning', () => {
  const input = matchupInput();
  const carriedPartyIds = new Set<string>();
  const scorer = scorerFor(input, carriedPartyIds);
  const initial = createInitialBattleState(input, 'player-0', new Map());
  const alternate = {
    ...initial,
    hp: new Map([['player-0', 1]]),
  };
  const retain = createBattleStateRetainer({
    beamWidth: 3,
    field: input.field,
    attackerRoster: input.attackerRoster,
    defenderRoster: input.defenderRoster,
    preserveStrictAlternates: true,
    matchupAnalyses: scorer.matchupAnalyses,
    stateCost: scorer.stateCost,
    compareStates: scorer.compareStates,
    carriedPartyIds,
  });

  const result = retain([initial, alternate]);
  expect(result.retained).toEqual(
    expect.arrayContaining([initial, alternate]),
  );
  expect(
    [...result.rejected.values()].some(
      (rejection) => rejection.cause === 'dominated',
    ),
  ).toBe(false);
});

it('does not merge states with different committed party members', () => {
  const input = matchupInput();
  const carriedPartyIds = new Set<string>();
  const scorer = scorerFor(input, carriedPartyIds);
  const initial = createInitialBattleState(input, 'player-0', new Map());
  const switched = {
    ...initial,
    actions: [
      {
        id: 'out',
        actor: 'attacker' as const,
        type: 'switch' as const,
        targetPokemonId: 'player-1',
      },
      {
        id: 'back',
        actor: 'attacker' as const,
        type: 'switch' as const,
        targetPokemonId: 'player-0',
      },
    ],
  };
  const retain = createBattleStateRetainer({
    beamWidth: 3,
    field: input.field,
    attackerRoster: input.attackerRoster,
    defenderRoster: input.defenderRoster,
    matchupAnalyses: scorer.matchupAnalyses,
    stateCost: scorer.stateCost,
    compareStates: scorer.compareStates,
    carriedPartyIds,
  });
  expect(retain([initial, switched]).retained).toHaveLength(2);
});
