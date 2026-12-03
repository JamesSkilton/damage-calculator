import { describe, expect, it } from 'vitest';
import {
  buildAutoPlan,
  buildFullAutoPlan,
  type AutoPlanInput,
  type AutoPlanOutcome,
} from './autoPlan';
import { buildBattleCalcBreakdowns } from './battleCalc';
import { buildBattlePlanResults } from './battlePlan';
import { calculateBattleSpeed } from 'calc-runtime';
import { getMovePriority } from './movePriority';
import { createBattleFieldDraft } from '../components/combatant/shared/battleFieldDraft';
import { createTeamDraft } from '../components/combatant/shared/combatantDraft';
import type {
  BattlePlanAction,
  BattlePlanMove,
  BattlePlanRosterEntry,
} from 'domain/battlePlan';

const move = (name: string): BattlePlanMove => ({
  name,
  isCrit: false,
  hits: 1,
  isStellarFirstUse: false,
  timesUsed: 1,
});

function createInput(
  attackerMoves: string[],
  defenderMoves: string[],
  overrides: Partial<AutoPlanInput['defender']> = {},
): AutoPlanInput {
  const team = createTeamDraft(9);
  const attacker = { ...team.attacker, moves: attackerMoves };
  const defender = { ...team.defender, ...overrides, moves: defenderMoves };
  const entry = (
    id: string,
    combatant: typeof attacker,
    moves: string[],
  ): BattlePlanRosterEntry => ({
    id,
    label: combatant.name,
    source: 'current',
    combatant,
    moves: moves.map(move),
  });
  return {
    generation: 9,
    attacker,
    defender,
    field: createBattleFieldDraft(9),
    attackerRoster: [entry('a', attacker, attackerMoves)],
    defenderRoster: [entry('d', defender, defenderMoves)],
    attackerRosterId: 'a',
    defenderRosterId: 'd',
    attackerMoves: attackerMoves.map(move),
    defenderMoves: defenderMoves.map(move),
    useRunAndBunAi: false,
  };
}

function summarizePlan(plan: ReturnType<typeof buildFullAutoPlan>) {
  return {
    outcome: plan.outcome,
    turns: plan.turns,
    lead: plan.startingAttackerId,
    attackerItem: plan.attackerItem,
    itemChanges: plan.itemChanges,
    notes: plan.notes.filter(
      (note) =>
        !note.startsWith('Assumes all moves hit;') &&
        !note.startsWith('Estimated chance of a party faint') &&
        !note.startsWith('Held items are prepared before battle;') &&
        !note.startsWith('Whole-battle item search reached its'),
    ),
    actions: plan.actions.map((action) =>
      action.type === 'move'
        ? `${action.actor}:${action.move.name}`
        : action.type === 'switch'
          ? `${action.actor}:switch:${action.targetPokemonId}`
          : action.type,
    ),
  };
}

function bruteForceShortFight(input: AutoPlanInput, maxTurns: number) {
  const options = input.attackerMoves.filter(
    (move) => move.name && move.name !== 'Swords Dance',
  );
  const opponentMove = input.defenderMoves[0];
  const branches: BattlePlanAction[][] = [];
  const visit = (actions: BattlePlanAction[], turns: number) => {
    if (turns === maxTurns) {
      branches.push(actions);
      return;
    }
    const results = buildBattlePlanResults({
      generation: input.generation,
      attacker: input.attacker,
      defender: input.defender,
      field: input.field,
      actions,
      attackerRoster: input.attackerRoster,
      defenderRoster: input.defenderRoster,
      attackerRosterId: input.attackerRosterId,
      defenderRosterId: input.defenderRosterId,
    });
    const last = results.at(-1);
    if (last && (last.attackerHp.max === 0 || last.defenderHp.max === 0)) {
      branches.push(actions);
      return;
    }
    for (const move of options) {
      const attackerPriority = getMovePriority(input.generation, move.name);
      const defenderPriority = getMovePriority(
        input.generation,
        opponentMove.name,
      );
      const attackerFirst =
        attackerPriority !== defenderPriority
          ? attackerPriority > defenderPriority
          : calculateBattleSpeed({
              generation: input.generation,
              combatant: input.attacker,
              field: input.field,
              side: 'attacker',
            }) >=
            calculateBattleSpeed({
              generation: input.generation,
              combatant: input.defender,
              field: input.field,
              side: 'defender',
            });
      const attackerAction: BattlePlanAction = {
        id: `oracle-attacker-${turns}`,
        actor: 'attacker',
        type: 'move',
        move,
      };
      const defenderAction: BattlePlanAction = {
        id: `oracle-defender-${turns}`,
        actor: 'defender',
        type: 'move',
        move: opponentMove,
      };
      const next = [
        ...actions,
        ...(attackerFirst
          ? [attackerAction, defenderAction]
          : [defenderAction, attackerAction]),
        {
          id: `oracle-end-${turns}`,
          actor: 'attacker' as const,
          type: 'end-turn' as const,
        },
      ];
      visit(next, turns + 1);
    }
  };
  visit([], 0);

  const evaluate = (actions: BattlePlanAction[]) => {
    const results = buildBattlePlanResults({
      generation: input.generation,
      attacker: input.attacker,
      defender: input.defender,
      field: input.field,
      actions,
      attackerRoster: input.attackerRoster,
      defenderRoster: input.defenderRoster,
      attackerRosterId: input.attackerRosterId,
      defenderRosterId: input.defenderRosterId,
    });
    const end = results.at(-1);
    const outcome: AutoPlanOutcome =
      end?.defenderHp.max === 0
        ? results.every((step) => step.attackerHp.min > 0)
          ? 'guaranteed-ko'
          : 'risky-ko'
        : 'no-ko';
    const koIndex = results.findIndex((step) => step.defenderHp.max === 0);
    const koTurn = Math.max(
      1,
      results
        .slice(0, koIndex + 1)
        .filter((step) => step.action.type === 'end-turn').length,
    );
    return {
      actions,
      outcome,
      turns: outcome === 'no-ko' ? maxTurns + 1 : koTurn,
      defenderHp: end?.defenderHp.max ?? 0,
      attackerHp: Math.min(
        ...results.map((step) => step.attackerHp.min),
        input.attacker.currentHp || Number.MAX_SAFE_INTEGER,
      ),
    };
  };
  const rank: Record<AutoPlanOutcome, number> = {
    'guaranteed-ko': 0,
    'risky-ko': 1,
    'no-ko': 2,
  };
  const scored = branches.map(evaluate);
  scored.sort(
    (left, right) =>
      rank[left.outcome] - rank[right.outcome] ||
      (left.outcome === 'no-ko'
        ? left.defenderHp - right.defenderHp
        : left.turns - right.turns) ||
      right.attackerHp - left.attackerHp,
  );
  return { branches: scored.length, best: scored[0] };
}

describe('Auto Plan baseline regressions', () => {
  it('counts an unset combatant HP as full HP when deriving safe answers', () => {
    const easy = createInput(['Thunderbolt'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });

    const plan = buildFullAutoPlan({
      generation: 9,
      field: easy.field,
      attackerRoster: easy.attackerRoster,
      defenderRoster: easy.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
      beamWidth: 1,
    });

    expect(plan.matchupMatrix?.d?.a).toMatchObject({
      turnsToKo: 1,
      safe: true,
    });
    expect(plan.answerSets?.d).toContain('a');
    expect(plan.bossOpponentId).toBe('d');
  });

  it('widens opponent move responses with each requested safety tier', () => {
    const input = createInput(
      ['Thunderbolt'],
      ['Tackle', 'Growl', 'Tail Whip', 'Leer'],
      { currentHp: 1 },
    );
    const plan = (safety: 'any' | 'no-death' | 'crit-safe') =>
      buildAutoPlan({ ...input, safety });
    const responseOptions = (safety: 'any' | 'no-death' | 'crit-safe') =>
      new Set(
        plan(safety)
          .decisionTrace?.filter(
            (entry) =>
              entry.decision === `opponent response (${safety}) on turn 1`,
          )
          .map((entry) => entry.option.replace(/ \(.*$/, '')),
      );

    expect(responseOptions('any')).toHaveProperty('size', 1);
    expect(responseOptions('no-death')).toHaveProperty('size', 4);
    expect(responseOptions('crit-safe')).toHaveProperty('size', 4);
  });

  it('uses the maximum possible hit count in zero-risk mode', () => {
    const input = createInput(['Thunderbolt'], ['Population Bomb']);
    const plan = buildAutoPlan({
      ...input,
      safety: 'crit-safe',
      attacker: { ...input.attacker, currentHp: 1 },
      attackerRoster: [
        {
          ...input.attackerRoster[0],
          combatant: { ...input.attacker, currentHp: 1 },
        },
      ],
    });
    const noCritPlan = buildAutoPlan({
      ...input,
      safety: 'no-death',
      attacker: { ...input.attacker, currentHp: 1 },
      attackerRoster: [
        {
          ...input.attackerRoster[0],
          combatant: { ...input.attacker, currentHp: 1 },
        },
      ],
    });

    expect(plan.decisionTrace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          decision: 'opponent response (crit-safe) on turn 1',
          option: expect.stringContaining('Population Bomb'),
          status: 'rejected',
        }),
      ]),
    );
    expect(noCritPlan.decisionTrace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          decision: 'opponent response (no-death) on turn 1',
          option: expect.stringContaining('Population Bomb'),
          status: 'rejected',
        }),
      ]),
    );
  });

  it('carries an opposing setup boost into the next safety branch', () => {
    const input = createInput(['Tackle'], ['Swords Dance', 'Tackle']);
    const attacker = { ...input.attacker, currentHp: 500 };
    const defender = { ...input.defender, currentHp: 100 };
    const plan = buildAutoPlan({
      ...input,
      safety: 'crit-safe',
      attacker,
      attackerRoster: [{ ...input.attackerRoster[0], combatant: attacker }],
      defender,
      defenderRoster: [{ ...input.defenderRoster[0], combatant: defender }],
    });

    expect(plan.decisionTrace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          decision: 'opponent response (crit-safe) on turn 1',
          option: expect.stringContaining('Swords Dance'),
          status: 'considered',
        }),
      ]),
    );
    expect(plan.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'state',
          actor: 'defender',
          boosts: expect.objectContaining({ atk: 2 }),
        }),
      ]),
    );
  });

  it('reports the unsafe response when no requested safety tier has a line', () => {
    const input = createInput(['Thunderbolt'], ['Tackle']);
    const plan = buildAutoPlan({
      ...input,
      attacker: { ...input.attacker, currentHp: 1 },
      attackerRoster: [
        {
          ...input.attackerRoster[0],
          combatant: { ...input.attacker, currentHp: 1 },
        },
      ],
      safety: 'crit-safe',
    });

    expect(plan.safetyTierAchieved).toBe('any');
    expect(plan.riskSources?.join(' ')).toContain('Tackle is unsafe');
  });

  it('does not treat an empty opposing held-item slot as unknown', () => {
    const input = createInput(['Thunderbolt'], ['Tackle']);
    const defender = {
      ...input.defender,
      item: undefined,
      ability: 'Pressure',
    };
    const plan = buildAutoPlan({
      ...input,
      safety: 'crit-safe',
      defender,
      defenderRoster: [{ ...input.defenderRoster[0], combatant: defender }],
    });

    expect(plan.notes.join(' ')).not.toContain('held item is unspecified');
    expect(plan.riskSources?.join(' ')).not.toContain(
      'held item is unspecified',
    );
  });

  it('does not certify zero risk when the opposing ability is unspecified', () => {
    const input = createInput(['Thunderbolt'], ['Tackle']);
    const defender = {
      ...input.defender,
      item: undefined,
      ability: undefined,
    };
    const plan = buildAutoPlan({
      ...input,
      safety: 'crit-safe',
      defender,
      defenderRoster: [{ ...input.defenderRoster[0], combatant: defender }],
    });

    expect(plan.safetyTierAchieved).not.toBe('crit-safe');
    expect(plan.notes.join(' ')).toContain("Defender's ability is unspecified");
    expect(plan.notes.join(' ')).not.toContain('held item is unspecified');
    expect(plan.riskSources?.join(' ')).toContain(
      "Defender's ability is unspecified",
    );
  });

  it('returns a conditional response policy for a zero-risk plan', () => {
    const input = createInput(['Thunderbolt'], ['Tackle', 'Growl'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const plan = buildAutoPlan({ ...input, safety: 'crit-safe' });

    expect(plan.safetyTierAchieved).toBe('crit-safe');
    expect(plan.conditionalPlan).toMatchObject({
      turn: 1,
      attackerMove: 'Thunderbolt',
      responses: [{ opponentMove: 'Tackle' }, { opponentMove: 'Growl' }],
    });
    expect(plan.conditionalPlan?.responses[0]?.actions.length).toBeGreaterThan(
      0,
    );
  });

  it('branches both action orders on a risk-tier speed tie', () => {
    const input = createInput(['Tackle'], ['Tackle']);
    const plan = buildAutoPlan({
      ...input,
      defender: input.attacker,
      defenderRoster: [
        { ...input.defenderRoster[0], combatant: input.attacker },
      ],
      safety: 'any',
    });
    const tiedResponses =
      plan.decisionTrace?.filter(
        (entry) =>
          entry.decision === 'opponent response (any) on turn 1' &&
          entry.option.includes('speed tie'),
      ) ?? [];

    expect(tiedResponses.map((entry) => entry.option)).toEqual(
      expect.arrayContaining([
        'Tackle (attacker first on speed tie)',
        'Tackle (defender first on speed tie)',
      ]),
    );
  });

  it('pins representative fight outputs at beam width one', () => {
    const easy = createInput(['Thunderbolt'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const easySecond = createInput(['Ice Beam'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const later = createInput(['Thunderbolt', 'Ice Beam'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const laterOpponent = createInput(['Earthquake'], ['Earthquake'], {
      species: 'Garchomp',
      types: ['Dragon', 'Ground'],
      ability: 'Rough Skin',
    });
    const laterPlan = buildFullAutoPlan({
      generation: 9,
      field: later.field,
      attackerRoster: [
        later.attackerRoster[0],
        { ...laterOpponent.attackerRoster[0], id: 'b' },
      ],
      defenderRoster: [
        later.defenderRoster[0],
        { ...laterOpponent.defenderRoster[0], id: 'd2' },
      ],
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
      beamWidth: 1,
    });
    const switching = createInput(['Tackle'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const switchPartner = createInput(['Thunderbolt'], ['Tackle']);
    const switchingPlan = buildFullAutoPlan({
      generation: 9,
      field: switching.field,
      attackerRoster: [
        switching.attackerRoster[0],
        { ...switchPartner.attackerRoster[0], id: 'b' },
      ],
      defenderRoster: switching.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      lockStartingAttacker: true,
      useRunAndBunAi: false,
      beamWidth: 1,
    });
    const setup = createInput(['Swords Dance', 'Quick Attack'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const setupPlan = buildFullAutoPlan({
      generation: 9,
      field: setup.field,
      attackerRoster: setup.attackerRoster,
      defenderRoster: setup.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
      beamWidth: 1,
    });
    const item = createInput(['Thunderbolt'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const itemPlan = buildFullAutoPlan({
      generation: 9,
      field: item.field,
      attackerRoster: item.attackerRoster,
      defenderRoster: item.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
      availableItems: [{ name: 'Life Orb', quantity: 1 }],
      beamWidth: 1,
    });
    expect([
      summarizePlan(
        buildFullAutoPlan({
          generation: 9,
          field: easy.field,
          attackerRoster: easy.attackerRoster,
          defenderRoster: easy.defenderRoster,
          attackerRosterId: 'a',
          defenderRosterId: 'd',
          useRunAndBunAi: false,
          beamWidth: 1,
        }),
      ),
      summarizePlan(
        buildFullAutoPlan({
          generation: 9,
          field: easySecond.field,
          attackerRoster: easySecond.attackerRoster,
          defenderRoster: easySecond.defenderRoster,
          attackerRosterId: 'a',
          defenderRosterId: 'd',
          useRunAndBunAi: false,
          beamWidth: 1,
        }),
      ),
      summarizePlan(laterPlan),
      summarizePlan(switchingPlan),
      summarizePlan(setupPlan),
      summarizePlan(itemPlan),
    ]).toMatchInlineSnapshot(`
      [
        {
          "actions": [
            "attacker:Thunderbolt",
            "defender:Tackle",
            "end-turn",
          ],
          "attackerItem": "Choice Band",
          "itemChanges": {},
          "lead": "a",
          "notes": [
            "Current held items already suit the plan.",
            "Safety tier achieved: Risk.",
          ],
          "outcome": "guaranteed-ko",
          "turns": 1,
        },
        {
          "actions": [
            "attacker:Ice Beam",
            "defender:Tackle",
            "end-turn",
            "attacker:Ice Beam",
            "defender:Tackle",
            "end-turn",
            "attacker:Ice Beam",
            "defender:Tackle",
            "end-turn",
            "attacker:Ice Beam",
            "defender:Tackle",
            "end-turn",
          ],
          "attackerItem": "Leftovers",
          "itemChanges": {
            "a": "Leftovers",
          },
          "lead": "a",
          "notes": [
            "No bag is loaded, so item stock is treated as unlimited.",
            "Safety tier achieved: Risk.",
          ],
          "outcome": "guaranteed-ko",
          "turns": 4,
        },
        {
          "actions": [
            "attacker:Thunderbolt",
            "defender:Tackle",
            "end-turn",
            "defender:switch:d2",
            "end-turn",
          ],
          "attackerItem": "Choice Band",
          "itemChanges": {},
          "lead": "a",
          "notes": [
            "Current held items already suit the plan.",
            "No party member can make progress against the next opponent.",
            "No safe answer was found for Defender in the matchup matrix.",
            "Safety tier achieved: Risk.",
          ],
          "outcome": "no-ko",
          "turns": 2,
        },
        {
          "actions": [
            "attacker:switch:b",
            "defender:Tackle",
            "end-turn",
            "attacker:Thunderbolt",
            "defender:Tackle",
            "end-turn",
          ],
          "attackerItem": "Choice Band",
          "itemChanges": {},
          "lead": "a",
          "notes": [
            "Current held items already suit the plan.",
            "Safety tier achieved: Risk.",
          ],
          "outcome": "guaranteed-ko",
          "turns": 2,
        },
        {
          "actions": [
            "attacker:Swords Dance",
            "state",
            "defender:Tackle",
            "end-turn",
            "attacker:Quick Attack",
            "defender:Tackle",
            "end-turn",
            "attacker:Quick Attack",
            "defender:Tackle",
            "end-turn",
            "attacker:Quick Attack",
            "defender:Tackle",
            "end-turn",
            "attacker:Quick Attack",
            "defender:Tackle",
            "end-turn",
          ],
          "attackerItem": "Leftovers",
          "itemChanges": {
            "a": "Leftovers",
          },
          "lead": "a",
          "notes": [
            "No bag is loaded, so item stock is treated as unlimited.",
            "Safety tier achieved: Risk.",
          ],
          "outcome": "guaranteed-ko",
          "turns": 5,
        },
        {
          "actions": [
            "attacker:Thunderbolt",
            "defender:Tackle",
            "end-turn",
          ],
          "attackerItem": "Choice Band",
          "itemChanges": {},
          "lead": "a",
          "notes": [
            "No item in your bag improves on what the party already holds.",
            "Safety tier achieved: Risk.",
          ],
          "outcome": "guaranteed-ko",
          "turns": 1,
        },
      ]
    `);
  });

  it('compares the pruned line with an exhaustive short-fight reference', () => {
    const input = {
      ...createInput(
        ['Thunderbolt', 'Ice Beam', 'Quick Attack', 'Tackle'],
        ['Tackle'],
        {
          species: 'Magikarp',
          types: ['Water'],
          ability: 'Swift Swim',
        },
      ),
      availableItems: [],
    };
    const oracle = bruteForceShortFight(input, 2);
    const plan = buildAutoPlan(input);
    const results = buildBattlePlanResults({
      generation: input.generation,
      attacker: input.attacker,
      defender: input.defender,
      field: input.field,
      actions: plan.actions,
      attackerRoster: input.attackerRoster,
      defenderRoster: input.defenderRoster,
      attackerRosterId: input.attackerRosterId,
      defenderRosterId: input.defenderRosterId,
    });
    const end = results.at(-1);
    const missedByPruning =
      plan.outcome !== oracle.best?.outcome ||
      (plan.outcome !== 'no-ko' && plan.turns !== oracle.best?.turns);

    expect(oracle.branches).toBeGreaterThan(1);
    expect(oracle.branches).toBe(13);
    expect(missedByPruning).toBe(false);
    expect(end?.defenderHp.max).toBe(0);
  });
});

describe('buildAutoPlan', () => {
  it('searches paralysis moves as one-turn support actions', () => {
    const input = createInput(['Thunder Wave', 'Tackle'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });

    const plan = buildAutoPlan(input);

    expect(
      plan.decisionTrace?.some(
        (entry) =>
          entry.decision.startsWith('move line') &&
          entry.option === 'Thunder Wave' &&
          entry.status !== 'rejected',
      ),
    ).toBe(true);
  });

  it('estimates faint probability from damage rolls and critical-hit chance', () => {
    const base = createInput(['Thunderbolt'], ['Tackle'], {
      species: 'Pikachu',
      types: ['Electric'],
      ability: 'Static',
      currentHp: 1,
      item: undefined,
    });
    const baseAttacker = {
      ...base.attacker,
      species: 'Magikarp',
      ability: 'Swift Swim',
      item: undefined,
    };
    const normal = buildBattleCalcBreakdowns({
      generation: base.generation,
      attacker: base.defender,
      defender: baseAttacker,
      field: base.field,
      moves: [move('Tackle')],
    })[0]?.details;
    const critical = buildBattleCalcBreakdowns({
      generation: base.generation,
      attacker: base.defender,
      defender: baseAttacker,
      field: base.field,
      moves: [{ ...move('Tackle'), isCrit: true }],
    })[0]?.details;

    expect(normal).toBeDefined();
    expect(critical).toBeDefined();
    const normalMax = Math.max(
      ...normal!.damageRollFrequency.map(({ damage }) => damage),
    );
    expect(
      normal!.damageRollFrequency.reduce((sum, { count }) => sum + count, 0),
    ).toBe(16);
    const criticalRolls = critical!.damageRollFrequency;
    expect(criticalRolls.reduce((sum, { count }) => sum + count, 0)).toBe(16);
    const hp = normalMax + 1;
    const expectedFaintProbability =
      criticalRolls
        .filter(({ damage }) => damage >= hp)
        .reduce((sum, { count }) => sum + count, 0) /
      criticalRolls.reduce((sum, { count }) => sum + count, 0) /
      24;
    expect(expectedFaintProbability).toBeGreaterThan(0);

    const attacker = { ...baseAttacker, currentHp: hp };
    const input: AutoPlanInput = {
      ...base,
      attacker,
      attackerRoster: [{ ...base.attackerRoster[0], combatant: attacker }],
      availableItems: [],
    };
    const plan = buildAutoPlan(input);

    expect(plan.estimatedFaintProbability).toBeCloseTo(
      expectedFaintProbability,
      8,
    );
    expect(
      plan.notes.some((note) =>
        note.includes('Estimated chance of a party faint'),
      ),
    ).toBe(true);
  });

  it('states that accuracy is ignored and flags inaccurate planned moves', () => {
    const base = createInput(['Stone Edge'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const inaccurateMove = { ...move('Stone Edge'), accuracy: 80 };
    const input = {
      ...base,
      attackerMoves: [inaccurateMove],
      attackerRoster: [{ ...base.attackerRoster[0], moves: [inaccurateMove] }],
    };
    const plan = buildAutoPlan({ ...input, availableItems: [] });

    expect(plan.notes).toContain(
      'Assumes all moves hit; move accuracy is not modeled.',
    );
    expect(
      plan.notes.some((note) => note.includes('Stone Edge (80% accuracy)')),
    ).toBe(true);
  });

  it('returns structured decisions and simulated HP for considered lines', () => {
    const input = createInput(['Thunderbolt', 'Quick Attack'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const plan = buildAutoPlan({ ...input, availableItems: [] });
    const moves = plan.decisionTrace?.filter((entry) =>
      entry.decision.startsWith('move line'),
    );

    expect(moves?.length).toBeGreaterThan(0);
    expect(moves?.some((entry) => entry.status === 'selected')).toBe(true);
    expect(moves?.some((entry) => entry.status === 'rejected')).toBe(true);
    expect(
      moves?.every(
        (entry) =>
          Number.isFinite(entry.cost) &&
          entry.lowestSimulatedHp !== undefined &&
          entry.reason.length > 0,
      ),
    ).toBe(true);
  });

  it('assumes opposing crits in crit-safe mode', () => {
    const input = createInput(['Thunderbolt'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const defenderCrits = (safety: 'any' | 'crit-safe') =>
      buildAutoPlan({ ...input, safety }).actions.flatMap((action) =>
        action.type === 'move' && action.actor === 'defender'
          ? [action.move.isCrit]
          : [],
      );

    expect(defenderCrits('any')).not.toContain(true);
    expect(defenderCrits('crit-safe')).toContain(true);
  });

  it('keeps the knocked-out side’s action slot in the KO turn', () => {
    const plan = buildAutoPlan(
      createInput(['Thunderbolt'], ['Tackle'], {
        species: 'Magikarp',
        types: ['Water'],
        ability: 'Swift Swim',
      }),
    );
    const moves = plan.actions.filter((action) => action.type === 'move');

    expect(plan.outcome).not.toBe('no-ko');
    expect(moves.map((action) => action.actor).sort()).toEqual([
      'attacker',
      'defender',
    ]);
  });

  it("only plans Fake Out on the attacker's first turn out", () => {
    const input = createInput(['Fake Out'], ['Tackle']);
    const chooseAttackerMoves = (attackerFirstTurnOut: boolean) =>
      buildAutoPlan({
        ...input,
        attackerFirstTurnOut,
      }).actions.flatMap((action) =>
        action.type === 'move' && action.actor === 'attacker'
          ? [action.move.name]
          : [],
      );

    expect(chooseAttackerMoves(true)).toContain('Fake Out');
    expect(chooseAttackerMoves(false)).not.toContain('Fake Out');
  });

  it("only considers Fake Out on the defender's first turn out", () => {
    const input = createInput(['Tackle'], ['Fake Out', 'Tackle']);
    const chooseDefenderMoves = (
      defenderFirstTurnOut: boolean,
      useRunAndBunAi: boolean,
    ) =>
      buildAutoPlan({
        ...input,
        useRunAndBunAi,
        defenderFirstTurnOut,
      }).actions.flatMap((action) =>
        action.type === 'move' && action.actor === 'defender'
          ? [action.move.name]
          : [],
      );

    for (const useRunAndBunAi of [true, false]) {
      expect(chooseDefenderMoves(true, useRunAndBunAi)).toContain('Fake Out');
      expect(chooseDefenderMoves(false, useRunAndBunAi)).not.toContain(
        'Fake Out',
      );
    }
  });

  it('plans a line that ends with the defender knocked out', () => {
    const plan = buildAutoPlan(
      createInput(['Thunderbolt', 'Quick Attack'], ['Tackle'], {
        species: 'Magikarp',
        types: ['Water'],
        ability: 'Swift Swim',
      }),
    );

    expect(plan.actions.length).toBeGreaterThan(0);
    expect(plan.outcome).not.toBe('no-ko');
    expect(
      plan.actions.some(
        (action) =>
          action.type === 'move' &&
          action.actor === 'attacker' &&
          action.move.name,
      ),
    ).toBe(true);
  });

  it('keeps a Choice item on a single move', () => {
    const input = createInput(
      ['Thunderbolt', 'Quick Attack', 'Iron Tail'],
      ['Tackle'],
      { species: 'Blissey', types: ['Normal'], ability: 'Natural Cure' },
    );
    const plan = buildAutoPlan({
      ...input,
      attacker: { ...input.attacker, item: 'Choice Specs' },
      availableItems: [],
    });
    const used = plan.actions.flatMap((action) =>
      action.type === 'move' && action.actor === 'attacker'
        ? [action.move.name]
        : [],
    );

    expect(plan.attackerItem).toBe('Choice Specs');
    expect(used.length).toBeGreaterThan(1);
    expect(new Set(used).size).toBe(1);
  });

  it('returns an empty plan when there are no damaging moves', () => {
    const plan = buildAutoPlan(createInput(['Growl'], ['Tackle']));

    expect(plan.actions).toEqual([]);
  });

  it('plans setup moves without calculation errors', () => {
    const input = createInput(['Swords Dance', 'Quick Attack'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const plan = buildAutoPlan(input);
    const results = buildBattlePlanResults({
      generation: 9,
      attacker: input.attacker,
      defender: input.defender,
      field: input.field,
      actions: plan.actions,
      attackerRoster: input.attackerRoster,
      defenderRoster: input.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
    });

    expect(plan.actions.length).toBeGreaterThan(0);
    expect(results.some((step) => step.error)).toBe(false);
  });

  it('only tries items from the bag when one is supplied', () => {
    const input = createInput(['Thunderbolt'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const plan = buildAutoPlan({
      ...input,
      attacker: { ...input.attacker, item: undefined },
      availableItems: [{ name: 'Leftovers', quantity: 1 }],
    });

    expect([undefined, 'Leftovers']).toContain(plan.attackerItem);
  });

  it('considers owned healing berries and excludes items without stock', () => {
    const input = createInput(['Tackle'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
      level: 10,
      item: undefined,
    });
    const attacker = {
      ...input.attacker,
      item: undefined,
      level: 10,
      currentHp: 10,
    };
    const plan = (quantity: number) =>
      buildFullAutoPlan({
        generation: 9,
        field: input.field,
        attackerRoster: [{ ...input.attackerRoster[0], combatant: attacker }],
        defenderRoster: input.defenderRoster,
        attackerRosterId: 'a',
        defenderRosterId: 'd',
        useRunAndBunAi: false,
        availableItems: [{ name: 'oran berry', quantity }],
      });

    expect(plan(1).itemChanges).toEqual({ a: 'Oran Berry' });
    expect(plan(0).itemChanges).toEqual({});
    expect(
      buildAutoPlan({
        ...input,
        attacker,
        attackerRoster: [{ ...input.attackerRoster[0], combatant: attacker }],
        availableItems: [{ name: 'Oran Berry', quantity: 1 }],
      }).attackerItem,
    ).toBe('Oran Berry');
    const sharedStock = buildFullAutoPlan({
      generation: 9,
      field: input.field,
      attackerRoster: [
        { ...input.attackerRoster[0], combatant: attacker },
        { ...input.attackerRoster[0], id: 'b', combatant: attacker },
      ],
      defenderRoster: input.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
      availableItems: [{ name: 'Oran Berry', quantity: 1 }],
    });
    expect(
      Object.values(sharedStock.itemChanges).filter(
        (item) => item === 'Oran Berry',
      ).length,
    ).toBeLessThanOrEqual(1);
  });

  it('considers owned passive items outside the generic shortlist', () => {
    const input = createInput(['Tackle'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
      level: 10,
      item: undefined,
    });
    const attacker = {
      ...input.attacker,
      species: 'Bulbasaur',
      types: ['Grass', 'Poison'] as const,
      ability: 'Overgrow',
      item: undefined,
      level: 10,
      currentHp: 20,
    };
    const plan = buildFullAutoPlan({
      generation: 9,
      field: input.field,
      attackerRoster: [{ ...input.attackerRoster[0], combatant: attacker }],
      defenderRoster: input.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
      availableItems: [{ name: 'Black Sludge', quantity: 1 }],
    });

    expect(plan.itemChanges).toEqual({ a: 'Black Sludge' });
  });
});

describe('buildFullAutoPlan', () => {
  it('prepares a passive item for the whole fight instead of spending a berry early', () => {
    const base = createInput(['Crunch'], ['Tackle'], {
      level: 50,
      item: undefined,
    });
    const attacker = {
      ...base.attacker,
      species: 'Umbreon',
      types: ['Dark'] as const,
      ability: 'Synchronize',
      level: 50,
      currentHp: 20,
      item: undefined,
    };
    const boss = {
      ...base.defender,
      name: 'Boss',
      species: 'Slowking',
      types: ['Water', 'Psychic'] as const,
      ability: 'Own Tempo',
      level: 50,
      item: undefined,
    };
    const blackGlassesDamage = buildBattleCalcBreakdowns({
      generation: base.generation,
      attacker: { ...attacker, item: 'Black Glasses' },
      defender: boss,
      field: base.field,
      moves: [move('Crunch')],
    })[0]?.details?.damageRollFrequency;
    const unboostedDamage = buildBattleCalcBreakdowns({
      generation: base.generation,
      attacker,
      defender: boss,
      field: base.field,
      moves: [move('Crunch')],
    })[0]?.details?.damageRollFrequency;
    expect(blackGlassesDamage).toBeDefined();
    expect(unboostedDamage).toBeDefined();
    const bossHp = Math.min(...blackGlassesDamage!.map(({ damage }) => damage));
    expect(
      Math.min(...unboostedDamage!.map(({ damage }) => damage)),
    ).toBeLessThan(bossHp);
    expect(
      Math.min(...blackGlassesDamage!.map(({ damage }) => damage)),
    ).toBeGreaterThanOrEqual(bossHp);
    const earlyOpponent = {
      ...base.defenderRoster[0],
      id: 'early',
      label: 'Early opponent',
      combatant: {
        ...base.defender,
        species: 'Magikarp',
        types: ['Water'] as const,
        ability: 'Swift Swim',
        level: 50,
        currentHp: 150,
        item: undefined,
      },
    };
    const bossOpponent = {
      ...base.defenderRoster[0],
      id: 'boss',
      label: 'Boss',
      combatant: { ...boss, currentHp: bossHp },
    };
    const plan = buildFullAutoPlan({
      generation: base.generation,
      field: base.field,
      attackerRoster: [{ ...base.attackerRoster[0], combatant: attacker }],
      defenderRoster: [earlyOpponent, bossOpponent],
      attackerRosterId: 'a',
      defenderRosterId: 'early',
      useRunAndBunAi: false,
      availableItems: [
        { name: 'Oran Berry', quantity: 1 },
        { name: 'Black Glasses', quantity: 1 },
      ],
      beamWidth: 1,
    });

    expect(plan.itemChanges).toEqual({ a: 'Black Glasses' });
    expect(plan.outcome).not.toBe('no-ko');
    expect(plan.notes).toContain(
      'Held items are prepared before battle; bag items are not used mid-fight.',
    );
    expect(
      plan.decisionTrace?.some(
        (decision) => decision.decision === 'whole-battle item allocation',
      ),
    ).toBe(true);

    const earlyOnly = {
      ...earlyOpponent,
      combatant: { ...earlyOpponent.combatant, currentHp: 1 },
    };
    const lookaheadInput = {
      generation: base.generation,
      field: base.field,
      attackerRoster: [{ ...base.attackerRoster[0], combatant: attacker }],
      defenderRoster: [earlyOnly],
      futureDefenderRoster: [bossOpponent],
      attackerRosterId: 'a',
      defenderRosterId: 'early',
      useRunAndBunAi: false,
      availableItems: [{ name: 'Black Glasses', quantity: 1 }],
      beamWidth: 1,
    };
    const withoutLookahead = buildFullAutoPlan({
      ...lookaheadInput,
      futureDefenderRoster: [],
    });
    const withLookahead = buildFullAutoPlan(lookaheadInput);

    expect(withoutLookahead.itemChanges).toEqual({});
    expect(withLookahead.itemChanges).toEqual({ a: 'Black Glasses' });
  });

  it('includes opponent responses to the switch-in in the conditional policy', () => {
    const input = createInput(['Growl'], ['Tackle', 'Growl'], {
      currentHp: 1,
    });
    const partner = {
      ...input.attacker,
      name: 'Partner',
      currentHp: 200,
    };
    const plan = buildFullAutoPlan({
      generation: 9,
      field: input.field,
      attackerRoster: [
        input.attackerRoster[0],
        {
          ...input.attackerRoster[0],
          id: 'b',
          label: 'Partner',
          combatant: partner,
          moves: [move('Thunderbolt')],
        },
      ],
      defenderRoster: input.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      lockStartingAttacker: true,
      useRunAndBunAi: false,
      safety: 'crit-safe',
      availableItems: [],
    });

    expect(plan.conditionalPlan).toMatchObject({
      attackerMove: 'Switch to Partner',
      responses: [{ opponentMove: 'Tackle' }, { opponentMove: 'Growl' }],
    });
  });

  it('preserves the zero-risk response policy in the full battle result', () => {
    const input = createInput(['Thunderbolt'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
      currentHp: 1,
    });
    const secondDefender = {
      ...input.defenderRoster[0],
      id: 'd2',
      combatant: { ...input.defenderRoster[0].combatant, currentHp: 1 },
    };
    const plan = buildFullAutoPlan({
      generation: 9,
      field: input.field,
      attackerRoster: input.attackerRoster,
      defenderRoster: [input.defenderRoster[0], secondDefender],
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
      safety: 'crit-safe',
      availableItems: [],
    });

    expect(plan.safetyTierAchieved).toBe('crit-safe');
    expect(plan.conditionalPlan?.responses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          opponentMove: 'Tackle',
          next: expect.objectContaining({ turn: 1 }),
        }),
      ]),
    );
  });

  it('does not treat an immunity to only the predicted move as a zero-risk switch', () => {
    const input = createInput(['Growl'], ['Hyper Beam', 'Shadow Ball']);
    const lead = {
      ...input.attacker,
      species: 'Snorlax',
      types: ['Normal'] as const,
      currentHp: 100,
    };
    const ghost = {
      ...input.attacker,
      species: 'Gengar',
      types: ['Ghost'] as const,
      currentHp: 130,
    };
    const defender = {
      ...input.defender,
      species: 'Machamp',
      currentHp: 100,
    };
    const build = (safety: 'any' | 'crit-safe') =>
      buildFullAutoPlan({
        generation: 9,
        field: input.field,
        attackerRoster: [
          {
            ...input.attackerRoster[0],
            label: 'Lead',
            combatant: lead,
            moves: [move('Growl')],
          },
          {
            ...input.attackerRoster[0],
            id: 'ghost',
            label: 'Ghost',
            combatant: ghost,
            moves: [move('Thunderbolt')],
          },
        ],
        defenderRoster: [
          {
            ...input.defenderRoster[0],
            combatant: defender,
            moves: [move('Hyper Beam'), move('Shadow Ball')],
          },
        ],
        attackerRosterId: 'a',
        defenderRosterId: 'd',
        lockStartingAttacker: true,
        useRunAndBunAi: false,
        safety,
        availableItems: [],
      });
    const plan = build('crit-safe');
    const riskPlan = build('any');

    expect(plan.decisionTrace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          option: expect.stringContaining('Ghost (ghost) (switch)'),
          status: 'rejected',
          reason: expect.stringContaining(
            'at least one considered opponent response',
          ),
        }),
      ]),
    );
    expect(riskPlan.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'switch',
          targetPokemonId: 'ghost',
        }),
      ]),
    );
    expect(riskPlan.safetyTierAchieved).toBe('any');
  });

  it('leads with the best matchup instead of switching on turn 1', () => {
    const weak = createInput(['Growl'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const strong = createInput(['Thunderbolt'], ['Tackle']);
    const plan = buildFullAutoPlan({
      generation: 9,
      field: weak.field,
      attackerRoster: [
        weak.attackerRoster[0],
        { ...strong.attackerRoster[0], id: 'b' },
      ],
      defenderRoster: weak.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
    });

    expect(plan.startingAttackerId).toBe('b');
    expect(plan.notes).toContain('Search widened through beam widths 1, 3.');
    expect(
      plan.decisionTrace?.filter(
        (entry) => entry.decision === 'lead selection',
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          option: 'Attacker (a)',
          status: 'considered',
        }),
        expect.objectContaining({ option: 'Attacker (b)', status: 'selected' }),
      ]),
    );
    expect(
      plan.actions.some(
        (action) => action.type === 'switch' && action.actor === 'attacker',
      ),
    ).toBe(false);
  });

  it('widens the whole-battle search through each requested beam width', () => {
    const input = createInput(['Thunderbolt'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const plan = buildFullAutoPlan({
      generation: input.generation,
      field: input.field,
      attackerRoster: input.attackerRoster,
      defenderRoster: input.defenderRoster,
      attackerRosterId: input.attackerRosterId,
      defenderRosterId: input.defenderRosterId,
      useRunAndBunAi: false,
      availableItems: [],
      beamWidth: 10,
    });

    expect(plan.outcome).toBe('guaranteed-ko');
    expect(plan.actions.length).toBeGreaterThan(0);
    expect(plan.notes).toContain(
      'Search widened through beam widths 1, 3, 10.',
    );
  });

  it('uses carried party condition and keeps a living lead', () => {
    const weak = createInput(['Thunderbolt'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const strong = createInput(['Thunderbolt'], ['Tackle']);
    const attackerRoster = [
      weak.attackerRoster[0],
      { ...strong.attackerRoster[0], id: 'b' },
    ];
    const initialPartyState = {
      a: {
        hp: { min: 20, max: 20 },
        item: weak.attacker.item,
        itemState: 'held' as const,
      },
      b: {
        hp: { min: 30, max: 30 },
        item: strong.attacker.item,
        itemState: 'held' as const,
      },
    };
    const plan = buildFullAutoPlan({
      generation: 9,
      field: weak.field,
      attackerRoster,
      defenderRoster: weak.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      initialPartyState,
      lockStartingAttacker: true,
      useRunAndBunAi: false,
    });

    expect(plan.startingAttackerId).toBe('a');
    expect(plan.itemChanges).toEqual({});
    expect(plan.actions.length).toBeGreaterThan(0);
    const results = buildBattlePlanResults({
      generation: 9,
      attacker: weak.attacker,
      defender: weak.defender,
      field: weak.field,
      actions: plan.actions,
      attackerRoster,
      defenderRoster: weak.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      initialPartyState,
    });
    expect(results[0].attackerHp.max).toBeLessThanOrEqual(20);
  });

  it('uses box Pokémon only when the carried party has room', () => {
    const weak = createInput(['Tackle'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const strong = createInput(['Thunderbolt'], ['Tackle']);
    const planWithPartySize = (partySize: number, beamWidth = 3) => {
      const party = Array.from({ length: partySize }, (_, index) => ({
        ...weak.attackerRoster[0],
        id: `party-${index}`,
        source: 'party',
      }));
      const attackerRoster = [
        ...party,
        { ...strong.attackerRoster[0], id: 'box', source: 'box' },
      ];
      const initialPartyState = Object.fromEntries(
        party.map((entry) => [
          entry.id,
          {
            hp: { min: 31, max: 31 },
            maxHp: 31,
            item: weak.attacker.item,
            itemState: 'held' as const,
          },
        ]),
      );
      return buildFullAutoPlan({
        generation: 9,
        field: weak.field,
        attackerRoster,
        defenderRoster: weak.defenderRoster,
        attackerRosterId: 'party-0',
        defenderRosterId: 'd',
        initialPartyState,
        lockStartingAttacker: true,
        useRunAndBunAi: false,
        beamWidth,
      });
    };
    expect(
      planWithPartySize(5).actions.some(
        (action) =>
          action.type === 'switch' &&
          action.actor === 'attacker' &&
          action.targetPokemonId === 'box',
      ),
    ).toBe(true);
    expect(
      planWithPartySize(6).actions.some(
        (action) =>
          action.type === 'switch' &&
          action.actor === 'attacker' &&
          action.targetPokemonId === 'box',
      ),
    ).toBe(false);
  });

  it('beats every opponent, sending in the next one after each KO', () => {
    const first = createInput(['Thunderbolt'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const second = createInput(['Thunderbolt'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const plan = buildFullAutoPlan({
      generation: 9,
      field: first.field,
      attackerRoster: first.attackerRoster,
      defenderRoster: [
        first.defenderRoster[0],
        { ...second.defenderRoster[0], id: 'd2' },
      ],
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
    });
    const switches = plan.actions.filter(
      (action) => action.type === 'switch' && action.actor === 'defender',
    );

    expect(plan.outcome).not.toBe('no-ko');
    expect(switches).toHaveLength(1);
  });

  it('does not equip an owned item when the whole plan does not improve', () => {
    const input = createInput(['Thunderbolt'], ['Tackle'], {
      species: 'Blissey',
      types: ['Normal'],
      ability: 'Natural Cure',
      item: undefined,
    });
    const attacker = { ...input.attacker, item: undefined };
    const plan = buildFullAutoPlan({
      generation: 9,
      field: input.field,
      attackerRoster: [{ ...input.attackerRoster[0], combatant: attacker }],
      defenderRoster: input.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
      availableItems: [{ name: 'Choice Specs', quantity: 1 }],
    });
    expect(plan.itemChanges).toEqual({});
  });
});
