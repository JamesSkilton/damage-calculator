import { describe, expect, it } from 'vitest';
import {
  buildAutoPlan,
  buildFullAutoPlan,
  buildFullAutoPlanParallel,
  type AutoPlanInput,
  type AutoPlanOutcome,
  type AutoPlanProgress,
  type AutoPlanConditionalPlan,
  type FullAutoPlanInput,
} from 'engine/autoPlan';
import { camperGavi } from 'test-fixtures/camperGavi';
import { planSegment } from 'engine/autoPlan/autoPlanTactical';
import {
  rankDefenderMoves,
  selectDefenderMoves,
} from 'engine/autoPlan/autoPlanMoves';
import { legacyParityFixtures } from 'adapters/tests/legacyParity.fixtures';
import { buildFullAutoPlanAtSafety } from 'engine/autoPlan/autoPlanBattleSearch';
import {
  rankLoadoutItemChoices,
  type OrderedFullBattleTrialRunner,
} from 'engine/autoPlan/autoPlanLoadout';
import {
  analyzeMatchups,
  counterQualityFor,
} from 'engine/autoPlan/autoPlanMatchups';
import { createInitialBattleState } from 'engine/autoPlan/autoPlanState';
import { createBattleStateScorer } from 'engine/autoPlan/autoPlanBeam';
import {
  faintProbabilityNote,
  getRiskSourcesFromTrace,
} from 'engine/autoPlan/autoPlanNotes';
import { buildBattleCalcBreakdowns } from 'engine/battleCalc';
import { buildBattlePlanResults } from 'engine/battlePlan';
import { calculateBattleSpeed } from 'calc-runtime';
import { getMovePriority } from 'engine/movePriority';
import { createBattleFieldDraft } from 'components/combatant/shared/battleFieldDraft';
import { createTeamDraft } from 'components/combatant/shared/combatantDraft';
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

function normalizeGeneratedActionIds<T>(value: T): T {
  const actionIds = new Map<string, string>();
  const normalize = (current: unknown): unknown => {
    if (Array.isArray(current)) return current.map(normalize);
    if (!current || typeof current !== 'object') return current;
    const record = current as Record<string, unknown>;
    const action =
      typeof record.id === 'string' &&
      typeof record.actor === 'string' &&
      typeof record.type === 'string';
    return Object.fromEntries(
      Object.entries(record).map(([key, child]) => {
        if (key !== 'id' || !action || typeof child !== 'string')
          return [key, normalize(child)];
        if (!actionIds.has(child))
          actionIds.set(child, `generated-${actionIds.size + 1}`);
        return [key, actionIds.get(child)];
      }),
    );
  };
  return normalize(value) as T;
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

describe('counter estimates', () => {
  it('uses the minimum damage roll rather than an optimistic one-hit KO', () => {
    const input = createInput(['Tackle'], ['Splash'], {
      ability: 'Overgrow',
      item: undefined,
    });
    const damage = buildBattleCalcBreakdowns({
      generation: input.generation,
      attacker: input.attacker,
      defender: input.defender,
      field: input.field,
      moves: input.attackerMoves,
    })[0].details!.possibleDamage;
    expect(damage[0]).toBeLessThan(damage.at(-1)!);
    const defender = {
      ...input.defenderRoster[0],
      combatant: { ...input.defender, currentHp: damage.at(-1)! },
    };
    const { matchupMatrix } = analyzeMatchups(
      { ...input, defenderRoster: [defender], safety: 'no-death' },
      [],
    );
    expect(matchupMatrix.d.a.turnsToKo).toBe(2);
  });

  it('respects move priority and surviving an attack before a slower knockout', () => {
    const makeBattle = (attack: string) => {
      const input = createInput([attack], ['Tackle'], {
        species: 'Snorlax',
        types: ['Normal'],
        level: 50,
        currentHp: 1,
        ability: 'Immunity',
        item: undefined,
      });
      const attacker = {
        ...input.attackerRoster[0],
        combatant: {
          ...input.attacker,
          level: 5,
          currentHp: 1,
          item: undefined,
          boosts: { ...input.attacker.boosts, spe: -6 },
        },
      };
      return {
        ...input,
        attackerRoster: [attacker],
        safety: 'no-death' as const,
      };
    };
    const priority = analyzeMatchups(makeBattle('Quick Attack'), []);
    expect(priority.matchupMatrix.d.a).toMatchObject({
      turnsToKo: 1,
      playerMovesFirst: true,
      safe: true,
    });
    const slower = analyzeMatchups(makeBattle('Tackle'), []);
    expect(slower.matchupMatrix.d.a.safe).toBe(false);
  });

  it('does not count Fake Out as a counter after its first turn', () => {
    const input = {
      ...createInput(['Fake Out'], ['Splash'], { currentHp: 1 }),
      safety: 'no-death' as const,
    };
    const fresh = createInitialBattleState(input, 'a', new Map());
    const later = { ...fresh, attackerFirstTurnOut: false };
    expect(
      analyzeMatchups(input, [], false, fresh).matchupMatrix.d.a.safe,
    ).toBe(true);
    expect(
      analyzeMatchups(input, [], false, later).matchupMatrix.d.a.safe,
    ).toBe(false);
  });

  it('values the proven Monferno Fire Spin counter over Diggersby against Stufful', () => {
    const input = createInput(
      ['Tackle'],
      ['Body Slam', 'Force Palm', 'Bulk Up'],
      {
        species: 'Stufful',
        name: 'Stufful',
        level: 17,
        ability: 'Fluffy',
        item: 'Sitrus Berry',
        nature: 'Careful',
        types: ['Normal', 'Fighting'],
        ivs: { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 },
      },
    );
    const monfernoMoves = [
      'Fire Spin',
      'Low Sweep',
      'Flame Wheel',
      'Mach Punch',
    ];
    const diggersbyMoves = ['Take Down', 'Double Kick', 'Quick Attack', 'Dig'];
    const monferno: BattlePlanRosterEntry = {
      ...input.attackerRoster[0],
      id: 'monferno',
      label: 'Monferno',
      combatant: {
        ...input.attacker,
        species: 'Monferno',
        name: 'Monferno',
        level: 21,
        ability: 'Vital Spirit',
        item: undefined,
        nature: 'Quiet',
        types: ['Fire', 'Fighting'],
        ivs: { hp: 18, atk: 31, def: 31, spa: 31, spd: 5, spe: 28 },
        moves: monfernoMoves,
      },
      moves: monfernoMoves.map(move),
    };
    const diggersby: BattlePlanRosterEntry = {
      ...input.attackerRoster[0],
      id: 'diggersby',
      label: 'Diggersby',
      combatant: {
        ...input.attacker,
        species: 'Diggersby',
        name: 'Diggersby',
        level: 21,
        ability: 'Cheek Pouch',
        item: 'Silk Scarf',
        nature: 'Hardy',
        types: ['Normal', 'Ground'],
        ivs: { hp: 3, atk: 17, def: 8, spa: 10, spd: 23, spe: 22 },
        moves: diggersbyMoves,
      },
      moves: diggersbyMoves.map(move),
    };
    const battle = {
      ...input,
      attackerRoster: [monferno, diggersby],
      attackerRosterId: monferno.id,
      safety: 'no-death' as const,
      useRunAndBunAi: true,
    };
    const { matchupAnalyses, matchupMatrix } = analyzeMatchups(battle, []);
    const state = createInitialBattleState(battle, monferno.id, new Map());
    const monfernoAnalysis = matchupAnalyses.get('monferno\u0000d')!;
    const diggersbyAnalysis = matchupAnalyses.get('diggersby\u0000d')!;
    expect(matchupMatrix.d.monferno.turnsToKo).toBe(2);
    expect(matchupMatrix.d.monferno.bestMove).toBe('Fire Spin');
    expect(
      counterQualityFor(battle, monfernoAnalysis, 'monferno', 'd', state),
    ).toBeGreaterThan(
      counterQualityFor(battle, diggersbyAnalysis, 'diggersby', 'd', state),
    );
    const requiredHp = monfernoAnalysis.quickCounter!.requiredHp;
    const incoming = monfernoAnalysis.opponentDamage;
    expect(incoming).toBeGreaterThan(0);
    const damaged = {
      ...state,
      hp: new Map([['monferno', requiredHp + incoming - 1]]),
    };
    expect(
      counterQualityFor(battle, monfernoAnalysis, 'monferno', 'd', damaged),
    ).toBeGreaterThan(0);
    expect(
      counterQualityFor(battle, monfernoAnalysis, 'monferno', 'd', {
        ...damaged,
        attackerId: 'diggersby',
      }),
    ).toBe(0);
    const scorer = createBattleStateScorer({
      beamWidth: 3,
      input: battle,
      matchupAnalyses,
      safeAnswersFor: () => ['monferno', 'diggersby'],
      carriedPartyIds: new Set(),
      allowPartyAdditions: true,
    });
    expect(
      scorer.compareStates(
        { ...state, hp: new Map([['diggersby', 1]]) },
        { ...state, hp: new Map([['monferno', 1]]) },
      ),
    ).toBeLessThan(0);
  });
});

describe('Auto Plan baseline regressions', () => {
  it('plans both turns of a charging move and ignores the avoided opponent hit', () => {
    const input = createInput(['Fly'], ['Tackle'], {
      species: 'Snorlax',
      name: 'Snorlax',
      types: ['Normal'],
      ability: 'Immunity',
      item: undefined,
      currentHp: 1,
    });
    const result = buildAutoPlan({
      ...input,
      safety: 'no-death',
      availableItems: [],
    });
    const attackerMoves = result.actions.filter(
      (action) => action.actor === 'attacker' && action.type === 'move',
    );
    expect(result.safetyTierAchieved).toBe('no-death');
    expect(result.turns).toBe(2);
    expect(
      attackerMoves.map((action) => action.type === 'move' && action.move.name),
    ).toEqual(['Fly', 'Fly']);
    const steps = buildBattlePlanResults({ ...input, actions: result.actions });
    expect(
      steps.some(
        (step) =>
          step.action.actor === 'defender' && step.movePhase === 'missed',
      ),
    ).toBe(true);
    expect(steps.at(-1)?.defenderHp.max).toBe(0);
  });

  it('filters actual AI predictions by probability and retains a most-likely fallback', () => {
    const { input } = legacyParityFixtures.find(
      (fixture) => fixture.id === 'gen9-comet-punch',
    )!;
    const ranked = rankDefenderMoves({
      generation: 9,
      ai: { ...input.attacker, item: undefined, currentHp: 100 },
      player: { ...input.defender, currentHp: 100 },
      field: input.field,
      aiMoves: [move('Toxic'), move('Tackle')],
      playerMoves: [move('Tackle')],
      firstTurnOut: true,
      berry: 'no',
      useRunAndBunAi: true,
      requireProbabilities: true,
    });
    const names = (selection?: Parameters<typeof selectDefenderMoves>[2]) =>
      selectDefenderMoves(ranked, 'no-death', selection).map((m) => m.name);
    expect(names()).toEqual(['Tackle', 'Toxic']);
    expect(names({ mode: 'most-likely' })).toEqual(['Tackle']);
    expect(names({ mode: 'threshold', minimumPercent: 10 })).toEqual([
      'Tackle',
      'Toxic',
    ]);
    expect(names({ mode: 'threshold', minimumPercent: 11 })).toEqual([
      'Tackle',
    ]);
    expect(names({ mode: 'threshold', minimumPercent: 95 })).toEqual([
      'Tackle',
    ]);
    expect(
      selectDefenderMoves(ranked, 'crit-safe', { mode: 'most-likely' }).map(
        (m) => m.name,
      ),
    ).toEqual(['Tackle', 'Toxic']);
    const tied = [
      { move: move('Tackle'), score: 0.4 },
      { move: move('Scratch'), score: 0.4 },
      { move: move('Growl'), score: 0.2 },
    ];
    expect(
      selectDefenderMoves(tied, 'no-death', { mode: 'most-likely' }).map(
        (m) => m.name,
      ),
    ).toEqual(['Tackle', 'Scratch']);
  });

  it('applies probability selection to tactical opponent responses', () => {
    const { input: fixture } = legacyParityFixtures.find(
      (item) => item.id === 'gen9-comet-punch',
    )!;
    const base = createInput(['V-create'], ['Tackle', 'Toxic']);
    const attacker = {
      ...fixture.defender,
      currentHp: 100,
      moves: ['V-create'],
    };
    const defender = {
      ...fixture.attacker,
      currentHp: 100,
      item: undefined,
      moves: ['Tackle', 'Toxic'],
    };
    const input: AutoPlanInput = {
      ...base,
      attacker,
      defender,
      field: fixture.field,
      attackerRoster: [{ ...base.attackerRoster[0], combatant: attacker }],
      defenderRoster: [{ ...base.defenderRoster[0], combatant: defender }],
      useRunAndBunAi: true,
      safety: 'no-death',
    };
    const responses = (opponentMoves: AutoPlanInput['opponentMoves']) => {
      const trace =
        buildAutoPlan({ ...input, opponentMoves }).decisionTrace ?? [];
      return trace
        .filter(
          (entry) =>
            entry.decision === 'opponent response (no-death) on turn 1',
        )
        .map((entry) => entry.option);
    };
    expect(
      responses(undefined).some((option) => option.includes('Toxic')),
    ).toBe(true);
    expect(
      responses({ mode: 'most-likely' }).some((option) =>
        option.includes('Toxic'),
      ),
    ).toBe(false);
    expect(
      responses({ mode: 'threshold', minimumPercent: 5 }).some((option) =>
        option.includes('Toxic'),
      ),
    ).toBe(true);
    expect(
      responses({ mode: 'threshold', minimumPercent: 20 }).some((option) =>
        option.includes('Toxic'),
      ),
    ).toBe(false);
  });

  it('reports the restricted no-death response setting in a whole-battle plan', () => {
    const input = createInput(['Thunderbolt'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const plan = buildFullAutoPlan({
      ...input,
      useRunAndBunAi: true,
      safety: 'no-death',
      opponentMoves: { mode: 'threshold', minimumPercent: 20 },
      beamWidth: 1,
      availableItems: [],
    });
    expect(plan.notes).toContain(
      'No-death checks opponent moves with at least 20% predicted probability, or the most likely moves if none qualify; other moves may cause a faint.',
    );
    expect(plan.safetyTierAchieved).toBe('no-death');
  });

  it('can plan with probability filtering when another roster member has no moves', () => {
    const input = createInput(['Thunderbolt'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const plan = buildFullAutoPlan({
      ...input,
      attackerRoster: [
        ...input.attackerRoster,
        {
          ...input.attackerRoster[0],
          id: 'no-moves',
          moves: [],
          combatant: { ...input.attacker, currentHp: 0, moves: [] },
        },
      ],
      useRunAndBunAi: true,
      safety: 'no-death',
      opponentMoves: { mode: 'most-likely' },
      beamWidth: 1,
      availableItems: [],
    });

    expect(plan.safetyTierAchieved).toBe('no-death');
    expect(plan.matchupMatrix?.d['no-moves'].safe).toBe(false);
  });

  it('rejects probability settings when the AI cannot predict an opponent move', () => {
    const { input } = legacyParityFixtures.find(
      (fixture) => fixture.id === 'gen9-comet-punch',
    )!;
    expect(() =>
      rankDefenderMoves({
        generation: 9,
        ai: input.attacker,
        player: input.defender,
        field: input.field,
        aiMoves: [move('Belch'), move('Tackle')],
        playerMoves: [move('Tackle')],
        firstTurnOut: true,
        berry: 'maybe',
        useRunAndBunAi: true,
        requireProbabilities: true,
      }),
    ).toThrow(/Cannot apply opponent move probabilities.*Belch/);
  });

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

    expect(plan.safetyTierAchieved).toBeUndefined();
    expect(plan.riskSources?.join(' ')).toContain('Tackle is unsafe');
  });

  it('does not report a safety-tier fallback when no whole-battle plan wins', () => {
    const input = createInput(['Thunderbolt'], ['Tackle']);
    const attacker = { ...input.attacker, currentHp: 1 };
    const plan = buildFullAutoPlan({
      ...input,
      attackerRoster: [{ ...input.attackerRoster[0], combatant: attacker }],
      safety: 'no-death',
      beamWidth: 1,
      availableItems: [],
    });

    expect(plan.outcome).toBe('no-ko');
    expect(plan.safetyTierAchieved).toBeUndefined();
    expect(plan.notes.join(' ')).toContain(
      'No complete plan was found within the search limits',
    );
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

    expect(plan.outcome).toBe('no-ko');
    expect(plan.actions).toEqual([]);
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
          ],
          "attackerItem": "Choice Specs",
          "itemChanges": {
            "a": "Choice Specs",
          },
          "lead": "a",
          "notes": [
            "No bag is loaded, so item stock is treated as unlimited.",
            "Safety tier achieved: Risk.",
          ],
          "outcome": "guaranteed-ko",
          "turns": 3,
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
            "No line was found that makes progress against the next opponent within the search limits.",
            "No safe answer was found for Defender in the matchup matrix.",
            "Incomplete plan: 1 opponent remains undefeated.",
            "No complete plan was found within the search limits.",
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
          ],
          "attackerItem": "Muscle Band",
          "itemChanges": {
            "a": "Muscle Band",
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

  it('filters unnecessary status berries from whole-battle item choices', () => {
    const input = createInput(['Tackle'], ['Body Slam']);
    const attacker = {
      ...input.attackerRoster[0],
      combatant: {
        ...input.attacker,
        ability: 'Overgrow',
        item: undefined,
      },
    };
    const defender = {
      ...input.defenderRoster[0],
      combatant: { ...input.defender, ability: 'Inner Focus' },
    };
    const choices = rankLoadoutItemChoices(
      { ...input, attackerRoster: [attacker], defenderRoster: [defender] },
      ['Cheri Berry', 'Pecha Berry', 'Lum Berry', 'Oran Berry'].map((name) => ({
        name,
        quantity: 1,
      })),
      [],
    ).get('a');

    expect(choices).toContain('Cheri Berry');
    expect(choices).toContain('Lum Berry');
    expect(choices).toContain('Oran Berry');
    expect(choices).not.toContain('Pecha Berry');
    const plan = buildFullAutoPlan({
      ...input,
      attackerRoster: [attacker],
      defenderRoster: [defender],
      beamWidth: 1,
      availableItems: [
        { name: 'Cheri Berry', quantity: 1 },
        { name: 'Pecha Berry', quantity: 1 },
      ],
    });
    const shortlist = plan.decisionTrace
      ?.filter((entry) => entry.decision === 'isolated item shortlist')
      .map((entry) => entry.option);
    expect(shortlist).toContain(`${attacker.label}: Cheri Berry`);
    expect(shortlist).not.toContain(`${attacker.label}: Pecha Berry`);
  });

  it('retains status berries for future opponents and existing conditions', () => {
    const input = createInput(['Tackle'], ['Tackle']);
    const attacker = {
      ...input.attackerRoster[0],
      combatant: {
        ...input.attacker,
        ability: 'Overgrow',
        item: undefined,
        status: 'brn' as const,
      },
    };
    const defender = {
      ...input.defenderRoster[0],
      combatant: { ...input.defender, ability: 'Inner Focus' },
    };
    const future = {
      ...defender,
      id: 'future',
      combatant: { ...defender.combatant, moves: ['Toxic'] },
      moves: [move('Toxic')],
    };
    const choices = rankLoadoutItemChoices(
      {
        ...input,
        attackerRoster: [attacker],
        defenderRoster: [defender],
        futureDefenderRoster: [future],
      },
      ['Pecha Berry', 'Rawst Berry', 'Chesto Berry'].map((name) => ({
        name,
        quantity: 1,
      })),
      [],
    ).get('a');

    expect(choices).toContain('Pecha Berry');
    expect(choices).toContain('Rawst Berry');
    expect(choices).not.toContain('Chesto Berry');
  });

  it('keeps berries when status sources or berry interactions are uncertain', () => {
    const input = createInput(['Tackle'], ['Tackle']);
    const attacker = {
      ...input.attackerRoster[0],
      combatant: { ...input.attacker, ability: 'Overgrow', item: undefined },
    };
    const defender = {
      ...input.defenderRoster[0],
      combatant: { ...input.defender, ability: 'Flame Body' },
    };
    const available = [{ name: 'Rawst Berry', quantity: 1 }];
    const choices = rankLoadoutItemChoices(
      { ...input, attackerRoster: [attacker], defenderRoster: [defender] },
      available,
      [],
    ).get('a');
    expect(choices).toContain('Rawst Berry');

    const held = {
      ...attacker,
      combatant: { ...attacker.combatant, item: 'Rawst Berry' },
    };
    const safeDefender = {
      ...defender,
      combatant: { ...defender.combatant, ability: 'Inner Focus' },
    };
    const heldChoices = rankLoadoutItemChoices(
      { ...input, attackerRoster: [held], defenderRoster: [safeDefender] },
      available,
      [],
    ).get('a');
    expect(heldChoices).toContain('Rawst Berry');

    const unburden = {
      ...attacker,
      combatant: { ...attacker.combatant, ability: 'Unburden' },
    };
    const unburdenChoices = rankLoadoutItemChoices(
      { ...input, attackerRoster: [unburden], defenderRoster: [safeDefender] },
      available,
      [],
    ).get('a');
    expect(unburdenChoices).toContain('Rawst Berry');

    const unknownMove = {
      ...safeDefender,
      combatant: { ...safeDefender.combatant, moves: ['Poison Jab'] },
      moves: [move('Poison Jab')],
    };
    const poisonChoices = rankLoadoutItemChoices(
      { ...input, attackerRoster: [attacker], defenderRoster: [unknownMove] },
      [{ name: 'Pecha Berry', quantity: 1 }],
      [],
    ).get('a');
    expect(poisonChoices).toContain('Pecha Berry');

    const continuationChoices = rankLoadoutItemChoices(
      {
        ...input,
        attackerRoster: [attacker],
        defenderRoster: [safeDefender],
        continuationActions: [],
      },
      available,
      [],
    ).get('a');
    expect(continuationChoices).toContain('Rawst Berry');
  });

  it('keeps berries for self-inflicted sleep and confusion', () => {
    const input = createInput(['Tackle', 'Rest', 'Outrage'], ['Tackle']);
    const attacker = {
      ...input.attackerRoster[0],
      combatant: { ...input.attacker, ability: 'Overgrow', item: undefined },
    };
    const defender = {
      ...input.defenderRoster[0],
      combatant: { ...input.defender, ability: 'Inner Focus' },
    };
    const choices = rankLoadoutItemChoices(
      { ...input, attackerRoster: [attacker], defenderRoster: [defender] },
      ['Chesto Berry', 'Persim Berry', 'Pecha Berry'].map((name) => ({
        name,
        quantity: 1,
      })),
      [],
    ).get('a');
    expect(choices).toContain('Chesto Berry');
    expect(choices).toContain('Persim Berry');
    expect(choices).not.toContain('Pecha Berry');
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
  it('keeps a surviving switch as safe after the opponent uses Fake Out', () => {
    const leadInput = createInput(['Splash'], ['Fake Out', 'Tackle'], {
      name: 'Buneary',
      species: 'Buneary',
      types: ['Normal'],
      level: 20,
      currentHp: 20,
      ability: 'Run Away',
      item: undefined,
    });
    const lead = leadInput.attackerRoster[0];
    const partner = {
      ...lead,
      id: 'partner',
      label: 'Partner',
      combatant: {
        ...lead.combatant,
        name: 'Partner',
        species: 'Pidgey',
        types: ['Normal', 'Flying'] as const,
        level: 20,
        currentHp: 50,
        ability: 'Keen Eye',
        item: undefined,
      },
      moves: [move('Quick Attack'), move('Tackle')],
    };
    const plan = buildFullAutoPlan({
      generation: 9,
      field: leadInput.field,
      attackerRoster: [lead, partner],
      defenderRoster: leadInput.defenderRoster,
      attackerRosterId: lead.id,
      defenderRosterId: leadInput.defenderRosterId,
      lockStartingAttacker: true,
      useRunAndBunAi: false,
      safety: 'no-death',
      availableItems: [],
      beamWidth: 1,
      counterCandidateLimit: 3,
      searchNodeBudget: 300,
    });

    expect(plan.outcome).not.toBe('no-ko');
    expect(plan.actions).toContainEqual(
      expect.objectContaining({
        actor: 'attacker',
        type: 'switch',
        targetPokemonId: 'partner',
      }),
    );
  });

  it('continues using the existing party rather than filling an open slot from the box', () => {
    const weak = createInput(['Tackle'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const strong = createInput(['Thunderbolt'], ['Tackle']);
    const lead = {
      ...weak.attackerRoster[0],
      id: 'lead',
      source: 'party' as const,
    };
    const partner = {
      ...strong.attackerRoster[0],
      id: 'partner',
      source: 'party' as const,
    };
    const box = {
      ...strong.attackerRoster[0],
      id: 'box',
      source: 'box' as const,
    };
    const history: BattlePlanAction[] = [
      { id: 'end', actor: 'attacker', type: 'end-turn' },
    ];
    const makePlan = (
      includePartner: boolean,
      allowContinuationSetupChanges = false,
    ) =>
      buildFullAutoPlan({
        generation: 9,
        field: weak.field,
        attackerRoster: includePartner ? [lead, partner, box] : [lead, box],
        defenderRoster: weak.defenderRoster,
        attackerRosterId: 'lead',
        defenderRosterId: 'd',
        useRunAndBunAi: false,
        beamWidth: 3,
        continuationActions: history,
        allowContinuationSetupChanges,
      });

    const withPartner = makePlan(true);
    expect(withPartner.actions.slice(history.length)).toContainEqual(
      expect.objectContaining({
        type: 'switch',
        actor: 'attacker',
        targetPokemonId: 'partner',
      }),
    );
    for (const plan of [withPartner, makePlan(false)]) {
      expect(plan.actions).not.toContainEqual(
        expect.objectContaining({
          type: 'switch',
          actor: 'attacker',
          targetPokemonId: 'box',
        }),
      );
      expect(plan.itemChanges).toEqual({});
    }
    expect(makePlan(false, true).actions.slice(history.length)).toContainEqual(
      expect.objectContaining({
        type: 'switch',
        actor: 'attacker',
        targetPokemonId: 'box',
      }),
    );
  });

  it('assigns a new item after the entered actions without changing their results', () => {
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
    const history: BattlePlanAction[] = [
      { id: 'hit', actor: 'attacker', type: 'move', move: move('Tackle') },
      { id: 'end', actor: 'attacker', type: 'end-turn' },
    ];
    const fullInput = {
      generation: 9 as const,
      field: input.field,
      attackerRoster: [{ ...input.attackerRoster[0], combatant: attacker }],
      defenderRoster: input.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
      availableItems: [{ name: 'Oran Berry', quantity: 1 }],
      continuationActions: history,
      allowContinuationSetupChanges: true,
    };
    const plan = buildFullAutoPlan(fullInput);
    expect(plan.itemChanges).toEqual({ a: 'Oran Berry' });
    expect(plan.actions.slice(0, history.length)).toEqual(history);
    expect(plan.actions[history.length]).toMatchObject({
      type: 'state',
      itemChanges: { a: 'Oran Berry' },
    });
    const before = buildBattlePlanResults({
      ...fullInput,
      attacker,
      defender: input.defender,
      actions: history,
    });
    const after = buildBattlePlanResults({
      ...fullInput,
      attacker,
      defender: input.defender,
      actions: plan.actions,
    });
    expect(after.slice(0, history.length)).toEqual(before);
    expect(after[history.length].heldItems.a).toBe('Oran Berry');
    expect(
      after.some((step) =>
        step.itemEvents.some((event) => event.includes('Oran Berry')),
      ),
    ).toBe(true);
  });

  it('does not reuse a berry already consumed in the entered turns', () => {
    const input = createInput(['Tackle'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
      level: 10,
      item: undefined,
    });
    const attacker = {
      ...input.attacker,
      item: 'Oran Berry',
      level: 10,
      currentHp: 10,
    };
    const history: BattlePlanAction[] = [
      { id: 'end', actor: 'attacker', type: 'end-turn' },
    ];
    const fullInput = {
      generation: 9 as const,
      field: input.field,
      attackerRoster: [{ ...input.attackerRoster[0], combatant: attacker }],
      defenderRoster: input.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
      availableItems: [],
      continuationActions: history,
      allowContinuationSetupChanges: true,
    };
    const results = buildBattlePlanResults({
      ...fullInput,
      attacker,
      defender: input.defender,
      actions: history,
    });
    expect(results[0].items.a).toBe('consumed');
    expect(buildFullAutoPlan(fullInput).itemChanges).toEqual({});
  });

  it('continues after a knockout without replaying the defeated opponent or changing items', () => {
    const input = createInput(['Tackle'], [], { currentHp: 1 });
    const next = {
      ...input.defenderRoster[0],
      id: 'next',
      label: 'Next opponent',
      combatant: { ...input.defender, currentHp: 10 },
    };
    const history: BattlePlanAction[] = [
      { id: 'first', actor: 'attacker', type: 'move', move: move('Tackle') },
      { id: 'end', actor: 'attacker', type: 'end-turn' },
    ];
    const fullInput = {
      generation: input.generation,
      field: input.field,
      attackerRoster: input.attackerRoster,
      defenderRoster: [...input.defenderRoster, next],
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
      availableItems: [{ name: 'Choice Band', quantity: 1 }],
      beamWidth: 1,
      continuationActions: history,
    };
    const plan = buildFullAutoPlan(fullInput);
    expect(plan.actions.slice(0, history.length)).toEqual(history);
    expect(plan.itemChanges).toEqual({});
    expect(plan.actions.slice(history.length)).toContainEqual(
      expect.objectContaining({
        type: 'switch',
        actor: 'defender',
        targetPokemonId: 'next',
      }),
    );
    expect(plan.outcome).not.toBe('no-ko');
    const results = buildBattlePlanResults({
      ...fullInput,
      attacker: input.attacker,
      defender: input.defender,
      actions: plan.actions,
    });
    expect(results.at(-1)?.defenderHp.max).toBe(0);
  });

  it('retains the active Choice lock and does not use Fake Out again', () => {
    const input = createInput(['Fake Out', 'Tackle'], [], {
      currentHp: 100,
    });
    const attacker = { ...input.attacker, item: 'Choice Band' };
    const history: BattlePlanAction[] = [
      { id: 'first', actor: 'attacker', type: 'move', move: move('Tackle') },
      { id: 'end', actor: 'attacker', type: 'end-turn' },
    ];
    const plan = buildFullAutoPlan({
      generation: input.generation,
      field: input.field,
      attackerRoster: [{ ...input.attackerRoster[0], combatant: attacker }],
      defenderRoster: input.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
      availableItems: [],
      beamWidth: 1,
      continuationActions: history,
    });
    const moves = plan.actions
      .slice(history.length)
      .filter(
        (action) => action.type === 'move' && action.actor === 'attacker',
      );
    expect(moves.length).toBeGreaterThan(0);
    expect(
      moves.every(
        (action) => action.type === 'move' && action.move.name === 'Tackle',
      ),
    ).toBe(true);
    expect(plan.itemChanges).toEqual({});
  });

  it('uses the type changes from earlier turns when planning attacks', () => {
    const input = createInput(['Soak', 'Bulldoze'], [], {
      species: 'Gyarados',
      types: ['Water', 'Flying'],
      ability: 'Intimidate',
      currentHp: 10,
    });
    const attacker = { ...input.attacker, item: undefined };
    const history: BattlePlanAction[] = [
      { id: 'soak', actor: 'attacker', type: 'move', move: move('Soak') },
      { id: 'end', actor: 'attacker', type: 'end-turn' },
    ];
    const plan = buildFullAutoPlan({
      generation: input.generation,
      field: input.field,
      attackerRoster: [{ ...input.attackerRoster[0], combatant: attacker }],
      defenderRoster: input.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
      availableItems: [],
      beamWidth: 1,
      continuationActions: history,
    });
    expect(plan.outcome).not.toBe('no-ko');
    expect(plan.actions.slice(history.length)).toContainEqual(
      expect.objectContaining({
        type: 'move',
        actor: 'attacker',
        move: expect.objectContaining({ name: 'Bulldoze' }),
      }),
    );
    const results = buildBattlePlanResults({
      ...input,
      attacker,
      attackerRoster: [{ ...input.attackerRoster[0], combatant: attacker }],
      actions: plan.actions,
    });
    expect(results.at(-1)?.defenderHp.max).toBe(0);
  });

  it('does not treat a Pokémon as newly switched in after an earlier turn', () => {
    const input = createInput(['Fake Out', 'Tackle'], [], { currentHp: 1 });
    const attacker = { ...input.attacker, item: undefined };
    const history: BattlePlanAction[] = [
      { id: 'splash', actor: 'attacker', type: 'move', move: move('Splash') },
      { id: 'end', actor: 'attacker', type: 'end-turn' },
    ];
    const plan = buildFullAutoPlan({
      generation: input.generation,
      field: input.field,
      attackerRoster: [{ ...input.attackerRoster[0], combatant: attacker }],
      defenderRoster: input.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
      beamWidth: 1,
      continuationActions: history,
    });
    expect(plan.actions.slice(history.length)).toContainEqual(
      expect.objectContaining({
        type: 'move',
        actor: 'attacker',
        move: expect.objectContaining({ name: 'Tackle' }),
      }),
    );
    expect(plan.actions.slice(history.length)).not.toContainEqual(
      expect.objectContaining({
        type: 'move',
        actor: 'attacker',
        move: expect.objectContaining({ name: 'Fake Out' }),
      }),
    );
  });

  it('uses stat corrections from the entered turns for the continuation', () => {
    const input = createInput(['Tackle'], [], {
      species: 'Blissey',
      types: ['Normal'],
      ability: 'Natural Cure',
    });
    const attacker = { ...input.attacker, item: undefined };
    const boostedAttacker = {
      ...attacker,
      boosts: { ...attacker.boosts, atk: 6 },
    };
    const calculate = (combatant: typeof attacker) =>
      buildBattleCalcBreakdowns({
        generation: input.generation,
        attacker: combatant,
        defender: input.defender,
        field: input.field,
        moves: [move('Tackle')],
      })[0].details!.possibleDamage;
    const boostedDamage = calculate(boostedAttacker)[0];
    expect(boostedDamage).toBeGreaterThan(calculate(attacker).at(-1)!);
    const defender = { ...input.defender, currentHp: boostedDamage };
    const history: BattlePlanAction[] = [
      { id: 'splash', actor: 'attacker', type: 'move', move: move('Splash') },
      { id: 'boost', actor: 'attacker', type: 'state', boosts: { atk: 6 } },
      { id: 'end', actor: 'attacker', type: 'end-turn' },
    ];
    const plan = buildFullAutoPlan({
      generation: input.generation,
      field: input.field,
      attackerRoster: [{ ...input.attackerRoster[0], combatant: attacker }],
      defenderRoster: [{ ...input.defenderRoster[0], combatant: defender }],
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
      beamWidth: 1,
      continuationActions: history,
    });
    expect(
      plan.actions
        .slice(history.length)
        .filter(
          (action) => action.type === 'move' && action.actor === 'attacker',
        ),
    ).toHaveLength(1);
    expect(plan.outcome).not.toBe('no-ko');
  });

  it('reports search stages without changing the resulting plan', () => {
    const base = createInput(['Tackle'], ['Tackle']);
    const input = {
      ...base,
      beamWidth: 3,
      availableItems: [],
    };
    const progress: AutoPlanProgress[] = [];
    const plan = buildFullAutoPlan(input, (update) => progress.push(update));
    const withoutProgress = buildFullAutoPlan(input);

    expect(summarizePlan(plan)).toEqual(summarizePlan(withoutProgress));
    expect(
      progress.some(({ message }) => message.includes('search width 1')),
    ).toBe(true);
    expect(
      progress.some(({ message }) => message.includes('search width 3')),
    ).toBe(true);
    expect(
      progress.some(({ message }) => message.includes('searching battle step')),
    ).toBe(true);
    expect(progress[0]).toMatchObject({ completed: 0, skipped: 0, total: 6 });
    for (let index = 1; index < progress.length; index++) {
      expect(progress[index].total).toBe(6);
      expect(progress[index].completed).toBeGreaterThanOrEqual(
        progress[index - 1].completed,
      );
      expect(progress[index].skipped).toBeGreaterThanOrEqual(
        progress[index - 1].skipped,
      );
      expect(
        progress[index].completed + progress[index].skipped,
      ).toBeLessThanOrEqual(6);
    }
    expect(progress.at(-1)!.completed + progress.at(-1)!.skipped).toBe(6);
  });

  it('reports a complete provisional plan before the search finishes', () => {
    const input = {
      ...createInput(['Tackle'], [], { currentHp: 1 }),
      safety: 'no-death' as const,
      beamWidth: 1,
      availableItems: [],
    };
    const events: string[] = [];
    const candidates: ReturnType<typeof buildFullAutoPlan>[] = [];
    const result = buildFullAutoPlan(
      input,
      ({ message }) => {
        if (message === 'Search complete') events.push('complete');
      },
      (candidate) => {
        events.push('candidate');
        candidates.push(candidate);
      },
    );
    expect(events[0]).toBe('candidate');
    expect(events.at(-1)).toBe('complete');
    expect(candidates[0].outcome).not.toBe('no-ko');
    expect(candidates[0].safetyTierAchieved).toBe('no-death');
    expect(summarizePlan(result)).toEqual(
      summarizePlan(buildFullAutoPlan(input)),
    );
  });

  it('does not certify an unfinished battle when the node budget is exhausted', () => {
    const base = createInput(['Thunderbolt'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
    });
    const plan = buildFullAutoPlanAtSafety(
      { ...base, safety: 'no-death', beamWidth: 3 },
      0,
      new Map(),
      new Map(),
    );
    expect(plan.outcome).toBe('no-ko');
    expect(plan.safetyTierAchieved).toBeUndefined();
    expect(plan.notes).toContain(
      'Search reached its 0-node budget; returning the best plan found so far.',
    );
  });

  it('distinguishes unresolved continuations from simulated faint risks', () => {
    expect(
      getRiskSourcesFromTrace([
        {
          decision: 'opponent response (no-death)',
          option: 'Tackle',
          cost: 0,
          status: 'rejected',
          reason: 'Continuation unresolved within the tactical search limits.',
        },
        {
          decision: 'opponent response (no-death)',
          option: 'Thunderbolt',
          cost: 0,
          status: 'rejected',
          reason: 'The attacker faints during this turn.',
        },
      ]),
    ).toEqual(['Thunderbolt is unsafe: The attacker faints during this turn.']);
    expect(faintProbabilityNote(0.00001)).toContain('<0.1%');
    expect(faintProbabilityNote(0)).toContain('0.0%');
  });

  it('accounts for fallback tiers and skips unused item checks', () => {
    const base = createInput([], []);
    const progress: AutoPlanProgress[] = [];
    buildFullAutoPlan(
      { ...base, safety: 'no-death', beamWidth: 1, availableItems: [] },
      (update) => progress.push(update),
    );
    expect(progress[0].total).toBe(10);
    expect(progress.at(-1)).toMatchObject({
      total: 10,
      completed: 2,
      skipped: 8,
    });
  });

  it('does not return a lower-tier line when crit-safe cannot be certified', () => {
    const input = createInput(['Thunderbolt'], ['Tackle']);
    const defender = {
      ...input.defender,
      ability: undefined,
    };
    const plan = buildFullAutoPlan({
      generation: input.generation,
      field: input.field,
      attackerRoster: input.attackerRoster,
      defenderRoster: [{ ...input.defenderRoster[0], combatant: defender }],
      attackerRosterId: input.attackerRosterId,
      defenderRosterId: input.defenderRosterId,
      useRunAndBunAi: false,
      safety: 'crit-safe',
      availableItems: [],
    });

    expect(plan.outcome).toBe('no-ko');
    expect(plan.actions).toEqual([]);
    expect(plan.safetyTierAchieved).toBeUndefined();
    expect(plan.riskSources?.join(' ')).toContain(
      "Defender's ability is unspecified",
    );
  });

  it('marks fallback checks skipped when the requested tier succeeds', () => {
    const base = createInput(['Tackle'], [], { currentHp: 1 });
    const progress: AutoPlanProgress[] = [];
    const result = buildFullAutoPlan(
      { ...base, safety: 'no-death', beamWidth: 1, availableItems: [] },
      (update) => progress.push(update),
    );
    expect(result.outcome).not.toBe('no-ko');
    expect(result.safetyTierAchieved).toBe('no-death');
    expect(progress.at(-1)!.skipped).toBeGreaterThanOrEqual(5);
    expect(progress.at(-1)!.completed + progress.at(-1)!.skipped).toBe(10);
  });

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

  describe('whole-battle item search', () => {
    it('tries the damage item where it changes the matchup first without dropping other trials', () => {
      const original = camperGavi.attackerRoster[0];
      const opponent = camperGavi.defenderRoster[0];
      const tackle = move('Tackle');
      const input = {
        ...camperGavi,
        attackerRoster: [
          {
            ...original,
            id: 'weak',
            label: 'Weak',
            combatant: { ...original.combatant, level: 10, item: undefined },
            moves: [tackle],
          },
          {
            ...original,
            id: 'strong',
            label: 'Strong',
            combatant: { ...original.combatant, level: 30, item: undefined },
            moves: [tackle],
          },
        ],
        defenderRoster: [
          { ...opponent, combatant: { ...opponent.combatant, currentHp: 25 } },
        ],
        attackerRosterId: 'weak',
        defenderRosterId: opponent.id,
        beamWidth: 1,
        safety: 'any' as const,
        availableItems: [{ name: 'Silk Scarf', quantity: 1 }],
      };

      const plan = buildFullAutoPlan(input);
      const trials = plan
        .decisionTrace!.filter(
          (entry) => entry.decision === 'whole-battle item allocation',
        )
        .map((entry) => entry.option);

      expect(trials[0]).toBe('Strong: Silk Scarf');
      expect(trials).toContain('Weak: Silk Scarf');
      expect(plan.itemChanges).toEqual({ strong: 'Silk Scarf' });
    });

    it('keeps an owned item available even without a matching attacking move', () => {
      const base = createInput(['Thunderbolt'], ['Tackle']);
      const plan = buildFullAutoPlan({
        ...base,
        beamWidth: 1,
        availableItems: [{ name: 'Silk Scarf', quantity: 1 }],
      });

      expect(plan.decisionTrace).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            decision: 'whole-battle item allocation',
            option: `${base.attackerRoster[0].label}: Silk Scarf`,
          }),
        ]),
      );
    });

    it('tries Choice Scarf first on the Pokémon that needs it to move first', () => {
      const original = camperGavi.attackerRoster[0];
      const opponent = camperGavi.defenderRoster[0];
      const rosterEntry = (id: string, level: number, currentHp: number) => ({
        ...original,
        id,
        label: id,
        combatant: {
          ...original.combatant,
          level,
          currentHp,
          item: undefined,
        },
        moves: [move('Tackle')],
      });
      const plan = buildFullAutoPlan({
        ...camperGavi,
        attackerRoster: [
          rosterEntry('fast', 30, 40),
          rosterEntry('slow', 16, 1),
        ],
        defenderRoster: [
          {
            ...opponent,
            combatant: {
              ...opponent.combatant,
              currentHp: 1,
              moves: ['Headbutt'],
            },
            moves: [move('Headbutt')],
          },
        ],
        attackerRosterId: 'fast',
        defenderRosterId: opponent.id,
        beamWidth: 1,
        safety: 'no-death',
        useRunAndBunAi: false,
        availableItems: [{ name: 'Choice Scarf', quantity: 1 }],
      });
      const trials = plan
        .decisionTrace!.filter(
          (entry) => entry.decision === 'whole-battle item allocation',
        )
        .map((entry) => entry.option);

      expect(trials[0]).toBe('slow: Choice Scarf');
      expect(trials).toContain('fast: Choice Scarf');
      expect(plan.safetyTierAchieved).toBe('no-death');
    });

    it('tries a status berry first where the opposing status move can matter', () => {
      const original = camperGavi.attackerRoster[0];
      const opponent = camperGavi.defenderRoster[0];
      const rosterEntry = (
        id: string,
        types: typeof original.combatant.types,
      ) => ({
        ...original,
        id,
        label: id,
        combatant: { ...original.combatant, item: undefined, types },
        moves: [move('Tackle')],
      });
      const plan = buildFullAutoPlan({
        ...camperGavi,
        attackerRoster: [
          rosterEntry('immune', ['Steel']),
          rosterEntry('vulnerable', ['Normal']),
        ],
        defenderRoster: [
          {
            ...opponent,
            combatant: {
              ...opponent.combatant,
              currentHp: 45,
              moves: ['Toxic'],
            },
            moves: [move('Toxic')],
          },
        ],
        attackerRosterId: 'immune',
        defenderRosterId: opponent.id,
        beamWidth: 1,
        safety: 'no-death',
        useRunAndBunAi: false,
        availableItems: [{ name: 'Pecha Berry', quantity: 1 }],
      });
      const trials = plan
        .decisionTrace!.filter(
          (entry) => entry.decision === 'whole-battle item allocation',
        )
        .map((entry) => entry.option);

      expect(trials[0]).toBe('vulnerable: Pecha Berry');
      expect(trials).toContain('immune: Pecha Berry');
      expect(plan.safetyTierAchieved).toBe('no-death');
    });

    const itemBattle = (
      leadMove: string,
      defenderHp: number,
      leadItem?: string,
      stock = 1,
    ) => {
      const base = createInput([leadMove], ['Tackle'], {
        level: 100,
        currentHp: defenderHp,
        item: undefined,
      });
      const lead = {
        ...base.attacker,
        level: 100,
        currentHp: 40,
        item: leadItem,
      };
      const finisher = {
        ...base.attacker,
        level: 100,
        currentHp: 55,
        item: undefined,
        moves: ['Extreme Speed'],
      };
      return {
        generation: base.generation,
        field: base.field,
        attackerRoster: [
          { ...base.attackerRoster[0], source: 'party', combatant: lead },
          {
            ...base.attackerRoster[0],
            id: 'b',
            source: 'party',
            combatant: finisher,
            moves: [move('Extreme Speed')],
          },
        ],
        defenderRoster: base.defenderRoster,
        attackerRosterId: 'a',
        defenderRosterId: 'd',
        lockStartingAttacker: true,
        useRunAndBunAi: false,
        safety: 'no-death' as const,
        beamWidth: 3,
        availableItems: [{ name: 'Silk Scarf', quantity: stock }],
      };
    };

    const expectVictory = (
      input: ReturnType<typeof itemBattle>,
      plan: ReturnType<typeof buildFullAutoPlan>,
    ) => {
      const attackerRoster = input.attackerRoster.map((entry) => ({
        ...entry,
        combatant: {
          ...entry.combatant,
          item: Object.hasOwn(plan.itemChanges, entry.id)
            ? plan.itemChanges[entry.id]
            : entry.combatant.item,
        },
      }));
      const results = buildBattlePlanResults({
        ...input,
        attacker: attackerRoster[0].combatant,
        defender: input.defenderRoster[0].combatant,
        attackerRoster,
        actions: plan.actions,
      });
      expect(results.at(-1)?.defenderHp.max).toBe(0);
      expect(
        results.every((step) => !step.error && step.attackerHp.min > 0),
      ).toBe(true);
    };

    it('equips a Pokémon missing from the initial unsuccessful line', () => {
      const input = itemBattle('Karate Chop', 85);
      const withoutItems = buildFullAutoPlanAtSafety(
        input,
        150,
        new Map(),
        new Map(),
      );
      expect(withoutItems.outcome).toBe('no-ko');
      expect(
        withoutItems.actions.some(
          (action) =>
            action.type === 'switch' && action.targetPokemonId === 'b',
        ),
      ).toBe(false);

      const plan = buildFullAutoPlan(input);
      expect(plan.safetyTierAchieved).toBe('no-death');
      expect(plan.itemChanges).toEqual({ b: 'Silk Scarf' });
      expect(plan.actions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'switch', targetPokemonId: 'b' }),
        ]),
      );
      expectVictory(input, plan);
    });

    it('tries a matching damage item on a reserve even with many competing loadouts', () => {
      const base = itemBattle('Karate Chop', 85);
      const input = {
        ...base,
        attackerRoster: [
          base.attackerRoster[0],
          ...Array.from({ length: 10 }, (_, index) => ({
            ...base.attackerRoster[0],
            id: `reserve-${index}`,
            label: `Reserve ${index}`,
            source: 'box',
            combatant: {
              ...base.attackerRoster[0].combatant,
              currentHp: 1,
              item: 'Pecha Berry',
            },
          })),
          {
            ...base.attackerRoster[1],
            label: 'Finisher',
            combatant: {
              ...base.attackerRoster[1].combatant,
              item: 'Pecha Berry',
            },
          },
        ],
        availableItems: [
          { name: 'Never-Melt Ice', quantity: 1 },
          { name: 'Cheri Berry', quantity: 10 },
          { name: 'Chesto Berry', quantity: 10 },
          { name: 'Oran Berry', quantity: 10 },
          { name: 'Silk Scarf', quantity: 1 },
        ],
      };
      const plan = buildFullAutoPlan(input);

      expect(plan.safetyTierAchieved).toBe('no-death');
      expect(plan.itemChanges.b).toBe('Silk Scarf');
      expectVictory(input, plan);
    });

    it('keeps individual item trials available for a combined loadout', () => {
      const input = itemBattle('Tackle', 108, undefined, 2);
      for (const id of ['a', 'b']) {
        const oneItem = buildFullAutoPlanAtSafety(
          input,
          150,
          new Map([[id, 'Silk Scarf']]),
          new Map(),
        );
        expect(oneItem.outcome).toBe('no-ko');
      }
      const plan = buildFullAutoPlan(input);
      expect(plan.safetyTierAchieved).toBe('no-death');
      expect(plan.itemChanges).toEqual({
        a: 'Silk Scarf',
        b: 'Silk Scarf',
      });
      expectVictory(input, plan);
    });

    it('tries shared item combinations even with a large roster', () => {
      const base = itemBattle('Tackle', 108, undefined, 2);
      const input = {
        ...base,
        attackerRoster: [
          ...base.attackerRoster,
          ...Array.from({ length: 10 }, (_, index) => ({
            ...base.attackerRoster[0],
            id: `reserve-${index}`,
            source: 'box',
            combatant: { ...base.attackerRoster[0].combatant, currentHp: 1 },
          })),
        ],
      };
      const plan = buildFullAutoPlan(input);

      expect(plan.safetyTierAchieved).toBe('no-death');
      expect(plan.itemChanges).toEqual({ a: 'Silk Scarf', b: 'Silk Scarf' });
      expectVictory(input, plan);
    });

    it('transfers an existing item when the bag has no spare', () => {
      const input = itemBattle('Karate Chop', 85, 'Silk Scarf', 0);
      const plan = buildFullAutoPlan(input);
      expect(plan.safetyTierAchieved).toBe('no-death');
      expect(plan.itemChanges).toEqual({ a: undefined, b: 'Silk Scarf' });
      expectVictory(input, plan);
    });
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

  describe('conditional whole-battle continuations', () => {
    it('rejects invalid search budgets in serial and parallel planning', async () => {
      const input = {
        ...createInput(['Tackle'], ['Tackle']),
        searchNodeBudget: 0,
      };
      expect(() => buildFullAutoPlan(input)).toThrow(
        'The search budget must be a positive whole number.',
      );
      await expect(
        buildFullAutoPlanParallel(input, async () => undefined),
      ).rejects.toThrow('The search budget must be a positive whole number.');
    });

    it('keeps opponent responses when the knockout depends on the damage roll', () => {
      const input = {
        ...createInput(['Thunder Shock'], ['Tackle', 'Growl'], {
          species: 'Magikarp',
          name: 'Magikarp',
          types: ['Water'],
          ability: 'Swift Swim',
          item: undefined,
          currentHp: 150,
        }),
        safety: 'no-death' as const,
      };
      const plan = planSegment(input, [input.attacker.item])[0];
      const responses = plan.conditionalPlan?.responses;
      expect(responses?.map((response) => response.opponentMove)).toEqual([
        'Tackle',
        'Growl',
      ]);
      if (!responses) throw new Error('Expected conditional responses');
      for (const response of responses) {
        const results = buildBattlePlanResults({
          ...input,
          actions: [...response.actions],
        });
        expect(results[0].defenderHp.min).toBe(0);
        expect(results[0].defenderHp.max).toBeGreaterThan(0);
        const opponentAction = results[1].action;
        expect(opponentAction.type).toBe('move');
        if (opponentAction.type !== 'move') throw new Error('Expected move');
        expect(opponentAction.move.skipped).not.toBe(true);
      }
    });

    it('reuses skipped knockout responses without merging earlier live responses', () => {
      const base = createInput(['Take Down'], ['Force Palm']);
      const entry = (
        name: string,
        moves: string[],
        overrides: Partial<AutoPlanInput['attacker']>,
        source: string,
      ): BattlePlanRosterEntry => ({
        ...base.attackerRoster[0],
        id: name,
        label: name,
        source,
        combatant: {
          ...base.attacker,
          name,
          species: name,
          gender: undefined,
          item: undefined,
          level: 21,
          moves,
          ...overrides,
        },
        moves: moves.map(move),
      });
      const diggersby = entry(
        'Diggersby',
        ['Take Down', 'Double Kick', 'Quick Attack', 'Dig'],
        {
          ability: 'Cheek Pouch',
          item: 'Silk Scarf',
          nature: 'Hardy',
          types: ['Normal', 'Ground'],
          ivs: { hp: 3, atk: 17, def: 8, spa: 10, spd: 23, spe: 22 },
        },
        'party',
      );
      const ponyta = entry(
        'Ponyta',
        ['Stomp', 'Flame Wheel', 'Tail Whip', 'Bounce'],
        {
          ability: 'Flame Body',
          item: 'Oran Berry',
          nature: 'Naive',
          types: ['Fire'],
          ivs: { hp: 3, atk: 2, def: 11, spa: 26, spd: 13, spe: 23 },
        },
        'box',
      );
      const monferno = entry(
        'Monferno',
        ['Fire Spin', 'Low Sweep', 'Flame Wheel', 'Mach Punch'],
        {
          ability: 'Vital Spirit',
          nature: 'Quiet',
          types: ['Fire', 'Fighting'],
          ivs: { hp: 18, atk: 31, def: 31, spa: 31, spd: 5, spe: 28 },
        },
        'box',
      );
      const riolu = entry(
        'Riolu',
        ['Force Palm', 'Body Slam'],
        {
          level: 18,
          ability: 'Inner Focus',
          item: 'Eviolite',
          nature: 'Jolly',
          types: ['Fighting'],
        },
        'opponent',
      );
      const stufful = entry(
        'Stufful',
        ['Body Slam', 'Force Palm', 'Bulk Up'],
        {
          level: 17,
          ability: 'Fluffy',
          item: 'Sitrus Berry',
          nature: 'Careful',
          types: ['Normal', 'Fighting'],
        },
        'opponent',
      );
      const mankey = entry(
        'Mankey',
        ['Outrage', 'Thrash', 'Stomping Tantrum', 'Smelling Salts'],
        {
          level: 17,
          ability: 'Defiant',
          item: 'Lum Berry',
          nature: 'Jolly',
          types: ['Fighting'],
        },
        'opponent',
      );
      const history: BattlePlanAction[] = [
        { id: 'a1', actor: 'attacker', type: 'move', move: move('Take Down') },
        { id: 'd1', actor: 'defender', type: 'move', move: move('Force Palm') },
        { id: 'e1', actor: 'attacker', type: 'end-turn' },
        { id: 'a2', actor: 'attacker', type: 'move', move: move('Take Down') },
        { id: 'd2', actor: 'defender', type: 'move', move: move('Force Palm') },
        { id: 'e2', actor: 'attacker', type: 'end-turn' },
        {
          id: 's1',
          actor: 'defender',
          type: 'switch',
          targetPokemonId: 'Stufful',
        },
        { id: 'e3', actor: 'attacker', type: 'end-turn', replacement: true },
      ];
      const input = {
        generation: base.generation,
        field: base.field,
        attackerRoster: [diggersby, ponyta, monferno],
        defenderRoster: [riolu, stufful, mankey],
        attackerRosterId: diggersby.id,
        defenderRosterId: riolu.id,
        continuationActions: history,
        allowContinuationSetupChanges: true,
        lockStartingAttacker: false,
        useRunAndBunAi: true,
        safety: 'no-death' as const,
        beamWidth: 3,
        counterCandidateLimit: 4,
        availableItems: [],
      };
      const plan = buildFullAutoPlanAtSafety(input, 6000, new Map(), new Map());
      expect(plan.outcome).toBe('guaranteed-ko');
      expect(
        plan.conditionalPlan?.responses.map((r) => r.opponentMove),
      ).toEqual(['Force Palm', 'Body Slam', 'Bulk Up']);
      if (!plan.conditionalPlan) throw new Error('Expected conditional plan');
      const paths = (policy: AutoPlanConditionalPlan): BattlePlanAction[][] =>
        policy.responses.flatMap((response) =>
          response.next
            ? paths(response.next).map((suffix) => [
                ...response.actions,
                ...suffix,
              ])
            : [[...response.actions]],
        );
      const allPaths = paths(plan.conditionalPlan);
      expect(allPaths.length).toBeGreaterThan(3);
      for (const actions of allPaths) {
        const results = buildBattlePlanResults({
          ...input,
          attacker: diggersby.combatant,
          defender: riolu.combatant,
          actions: [...history, ...actions],
        });
        expect(
          results.every((step) => !step.error && step.attackerHp.min > 0),
        ).toBe(true);
        expect(results.at(-1)?.defenderHp.max).toBe(0);
      }

      const fixedTeam = {
        ...input,
        attackerRoster: input.attackerRoster.map((member) => ({
          ...member,
          source: 'party',
        })),
        allowContinuationSetupChanges: false,
      };
      expect(
        buildFullAutoPlan({ ...fixedTeam, searchNodeBudget: 600 })
          .safetyTierAchieved,
      ).not.toBe('no-death');
      expect(
        buildFullAutoPlan({ ...fixedTeam, searchNodeBudget: 6000 })
          .safetyTierAchieved,
      ).toBe('no-death');
    }, 30000);

    const conditionalBattle = (hp: number, switchFirst: boolean) => {
      const base = createInput(['Tackle'], ['Tackle', 'Toxic'], {
        name: 'Electrode',
        species: 'Electrode',
        types: ['Electric'],
        level: 50,
        currentHp: 1,
        item: undefined,
      });
      const snorlax = {
        ...base.attacker,
        name: 'Snorlax',
        species: 'Snorlax',
        types: ['Normal'] as const,
        level: 50,
        currentHp: hp,
        item: undefined,
        moves: ['Tackle'],
      };
      const lead = switchFirst
        ? {
            ...base.attacker,
            name: 'Lead',
            level: 50,
            currentHp: 200,
            moves: ['Growl'],
          }
        : snorlax;
      const attackerRoster: BattlePlanRosterEntry[] = [
        {
          ...base.attackerRoster[0],
          label: lead.name,
          source: 'party',
          combatant: lead,
          moves: [move(switchFirst ? 'Growl' : 'Tackle')],
        },
        ...(switchFirst
          ? [
              {
                ...base.attackerRoster[0],
                id: 'b',
                label: 'Snorlax',
                source: 'party',
                combatant: snorlax,
                moves: [move('Tackle')],
              },
            ]
          : []),
      ];
      const defenderRoster: BattlePlanRosterEntry[] = [
        { ...base.defenderRoster[0], label: 'Electrode' },
        {
          ...base.defenderRoster[0],
          id: 'd2',
          label: 'Magikarp',
          combatant: {
            ...base.defender,
            name: 'Magikarp',
            species: 'Magikarp',
            types: ['Water'],
            ability: 'Swift Swim',
            moves: ['Splash'],
          },
          moves: [move('Splash')],
        },
      ];
      return {
        generation: base.generation,
        field: base.field,
        attackerRoster,
        defenderRoster,
        attackerRosterId: 'a',
        defenderRosterId: 'd',
        lockStartingAttacker: true,
        useRunAndBunAi: false,
        safety: 'no-death' as const,
        beamWidth: 3,
        availableItems: [],
      };
    };

    it.each([
      [false, 'no-death'],
      [true, 'no-death'],
      [false, 'crit-safe'],
      [true, 'crit-safe'],
    ] as const)(
      'continues every poisoned and unpoisoned branch (switch first: %s, %s)',
      (switchFirst, safety) => {
        const input = { ...conditionalBattle(200, switchFirst), safety };
        const plan = buildFullAutoPlanAtSafety(
          input,
          200,
          new Map(),
          new Map(),
        );
        expect(plan.outcome).toBe('guaranteed-ko');
        expect(
          plan.conditionalPlan?.responses.map((r) => r.opponentMove),
        ).toEqual(['Tackle', 'Toxic']);
        if (!plan.conditionalPlan) throw new Error('Expected conditional plan');

        const paths = (policy: AutoPlanConditionalPlan): BattlePlanAction[][] =>
          policy.responses.flatMap((response) =>
            response.next
              ? paths(response.next).map((suffix) => [
                  ...response.actions,
                  ...suffix,
                ])
              : [[...response.actions]],
          );
        const allPaths = paths(plan.conditionalPlan);
        expect(allPaths.length).toBeGreaterThanOrEqual(2);
        const finalStatuses = allPaths.map((actions) => {
          const results = buildBattlePlanResults({
            ...input,
            attacker: input.attackerRoster[0].combatant,
            defender: input.defenderRoster[0].combatant,
            actions,
          });
          const replacement = actions.findIndex(
            (action) =>
              action.type === 'switch' &&
              action.actor === 'defender' &&
              action.targetPokemonId === 'd2',
          );
          expect(replacement).toBeGreaterThan(0);
          expect(results[replacement - 1].defenderHp.max).toBe(0);
          expect(results.at(-1)?.defenderHp.max).toBe(0);
          expect(
            results.every((step) => !step.error && step.attackerHp.min > 0),
          ).toBe(true);
          return results.at(-1)?.statuses[switchFirst ? 'b' : 'a'];
        });
        expect(finalStatuses).toContain('tox');
        expect(finalStatuses).toContain(undefined);
      },
    );

    it('does not certify a plan when a response cannot survive the full battle', () => {
      const plan = buildFullAutoPlanAtSafety(
        conditionalBattle(40, false),
        200,
        new Map(),
        new Map(),
      );
      expect(plan.outcome).toBe('no-ko');
      expect(plan.conditionalPlan).toBeUndefined();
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
    const defenderMoves = [
      ...plan.actions,
      ...(plan.conditionalPlan?.responses.flatMap(({ actions }) => actions) ??
        []),
    ].filter((action) => action.actor === 'defender' && action.type === 'move');
    expect(defenderMoves.length).toBeGreaterThan(0);
    expect(
      defenderMoves.every(
        (action) => action.type === 'move' && action.move.isCrit,
      ),
    ).toBe(true);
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

  it('can bait a different attack with a switch before switching to a counter', () => {
    const base = createInput(['Splash'], ['Close Combat', 'Fire Punch']);
    const entry = (
      id: string,
      species: string,
      types: BattlePlanRosterEntry['combatant']['types'],
      moves: string[],
      currentHp: number,
    ): BattlePlanRosterEntry => ({
      ...base.attackerRoster[0],
      id,
      label: species,
      combatant: {
        ...base.attacker,
        species,
        name: species,
        types,
        currentHp,
        ability: undefined,
        item: undefined,
        moves,
      },
      moves: moves.map(move),
    });
    const attackerRoster = [
      entry('lead', 'Snorlax', ['Normal'], ['Splash'], 0),
      entry('pivot', 'Scizor', ['Bug', 'Steel'], ['Splash'], 0),
      entry('counter', 'Kyogre', ['Water'], ['Surf'], 45),
    ];
    const defender = {
      ...base.defenderRoster[0],
      combatant: {
        ...base.defender,
        species: 'Machamp',
        name: 'Machamp',
        types: ['Fighting'] as const,
        ability: 'Guts',
        item: undefined,
        currentHp: 80,
      },
    };
    const input: FullAutoPlanInput = {
      generation: 9,
      field: base.field,
      attackerRoster,
      defenderRoster: [defender],
      attackerRosterId: 'lead',
      defenderRosterId: 'd',
      lockStartingAttacker: true,
      useRunAndBunAi: false,
      safety: 'any',
      beamWidth: 3,
      availableItems: [],
    };
    const plan = buildFullAutoPlanAtSafety(input, 300, new Map(), new Map());

    expect(plan.outcome).not.toBe('no-ko');
    expect(
      plan.actions
        .filter(
          (action) => action.type === 'switch' && action.actor === 'attacker',
        )
        .map((action) => action.type === 'switch' && action.targetPokemonId),
    ).toEqual(['pivot', 'counter']);
    expect(
      plan.actions
        .filter(
          (action) => action.type === 'move' && action.actor === 'defender',
        )
        .map((action) => action.type === 'move' && action.move.name),
    ).toEqual(expect.arrayContaining(['Close Combat', 'Fire Punch']));
    const results = buildBattlePlanResults({
      ...input,
      attacker: attackerRoster[0].combatant,
      defender: defender.combatant,
      actions: plan.actions,
    });
    expect(results.at(-1)?.defenderHp.max).toBe(0);
    expect(
      results.every((step) => !step.error && step.attackerHp.max > 0),
    ).toBe(true);
    const expanded = buildFullAutoPlanAtSafety(
      { ...input, counterCandidateLimit: 1 },
      300,
      new Map(),
      new Map(),
    );
    expect(expanded.outcome).not.toBe('no-ko');
    expect(expanded.notes).toContain(
      'The initial counter shortlist did not produce a complete plan; the search expanded to other candidates.',
    );
    expect(
      expanded.actions
        .filter(
          (action) => action.type === 'switch' && action.actor === 'attacker',
        )
        .map((action) => action.type === 'switch' && action.targetPokemonId),
    ).toEqual(['pivot', 'counter']);
    const counterSearch = buildFullAutoPlanAtSafety(
      { ...input, searchCounterSwitches: true },
      300,
      new Map(),
      new Map(),
    );
    expect(counterSearch.outcome).not.toBe('no-ko');
    expect(
      counterSearch.actions
        .filter(
          (action) => action.type === 'switch' && action.actor === 'attacker',
        )
        .map((action) => action.type === 'switch' && action.targetPokemonId),
    ).toEqual(['pivot', 'counter']);
    expect(
      counterSearch.decisionTrace?.some(
        (entry) =>
          entry.decision === `counter switch shortlist vs ${defender.label}` &&
          entry.option === 'Scizor then Kyogre',
      ),
    ).toBe(true);
    const strict = buildFullAutoPlanAtSafety(
      { ...input, safety: 'crit-safe', searchCounterSwitches: true },
      300,
      new Map(),
      new Map(),
    );
    expect(strict.outcome).toBe('no-ko');
  });

  it('can pivot through Intimidate to a counter when the predicted move does not change', () => {
    const base = createInput(['Splash'], ['Tackle'], {
      name: 'Machamp',
      species: 'Machamp',
      types: ['Fighting'],
      level: 50,
      ability: 'Guts',
      item: undefined,
      currentHp: 1,
    });
    const lead = {
      ...base.attackerRoster[0],
      id: 'lead',
      combatant: {
        ...base.attacker,
        species: 'Snorlax',
        name: 'Snorlax',
        types: ['Normal'] as const,
        level: 50,
        ability: undefined,
        item: undefined,
        currentHp: 0,
      },
    };
    const pivot = {
      ...lead,
      id: 'pivot',
      label: 'Gyarados',
      combatant: {
        ...lead.combatant,
        species: 'Gyarados',
        name: 'Gyarados',
        types: ['Water', 'Flying'] as const,
        ability: 'Intimidate',
      },
    };
    const counterCombatant = {
      ...lead.combatant,
      species: 'Kyogre',
      name: 'Kyogre',
      types: ['Water'] as const,
      moves: ['Quick Attack'],
    };
    const switchDamage = buildBattleCalcBreakdowns({
      generation: 9,
      attacker: base.defender,
      defender: counterCombatant,
      field: base.field,
      moves: [move('Tackle')],
    })[0].details!.possibleDamage.at(-1)!;
    const counter = {
      ...lead,
      id: 'counter',
      label: 'Kyogre',
      combatant: { ...counterCombatant, currentHp: switchDamage },
      moves: [move('Quick Attack')],
    };
    const input: FullAutoPlanInput = {
      generation: 9,
      field: base.field,
      attackerRoster: [lead, pivot, counter],
      defenderRoster: base.defenderRoster,
      attackerRosterId: 'lead',
      defenderRosterId: 'd',
      lockStartingAttacker: true,
      useRunAndBunAi: false,
      safety: 'no-death',
      beamWidth: 3,
      availableItems: [],
    };
    const plan = buildFullAutoPlanAtSafety(
      { ...input, searchCounterSwitches: true },
      300,
      new Map(),
      new Map(),
    );

    expect(
      buildFullAutoPlanAtSafety(input, 300, new Map(), new Map()).outcome,
    ).toBe('no-ko');
    expect(plan.outcome).toBe('guaranteed-ko');
    expect(
      plan.actions.flatMap((action) =>
        action.type === 'switch' && action.actor === 'attacker'
          ? [action.targetPokemonId]
          : [],
      ),
    ).toEqual(['pivot', 'counter']);
    const results = buildBattlePlanResults({
      ...input,
      attacker: lead.combatant,
      defender: base.defender,
      actions: plan.actions,
    });
    expect(results.at(-1)?.defenderHp.max).toBe(0);
    expect(
      results.every((step) => !step.error && step.attackerHp.min > 0),
    ).toBe(true);
  });

  it('can switch through immunities to bring a low-HP counter in safely', () => {
    const base = createInput(['Splash'], ['Earthquake', 'Thunderbolt']);
    const entry = (
      id: string,
      species: string,
      types: BattlePlanRosterEntry['combatant']['types'],
      moves: string[],
      currentHp: number,
    ): BattlePlanRosterEntry => ({
      ...base.attackerRoster[0],
      id,
      label: species,
      combatant: {
        ...base.attacker,
        species,
        name: species,
        types,
        currentHp,
        ability: undefined,
        item: undefined,
        moves,
      },
      moves: moves.map(move),
    });
    const attackerRoster = [
      entry('lead', 'Pikachu', ['Electric'], ['Splash'], 0),
      entry('flying', 'Gyarados', ['Water', 'Flying'], ['Splash'], 0),
      entry('ground', 'Garchomp', ['Dragon', 'Ground'], ['Earthquake'], 1),
    ];
    const defender = {
      ...base.defenderRoster[0],
      combatant: {
        ...base.defender,
        species: 'Electivire',
        name: 'Electivire',
        types: ['Electric'] as const,
        ability: 'Motor Drive',
        item: undefined,
        currentHp: 70,
      },
    };
    const input: FullAutoPlanInput = {
      generation: 9,
      field: base.field,
      attackerRoster,
      defenderRoster: [defender],
      attackerRosterId: 'lead',
      defenderRosterId: 'd',
      lockStartingAttacker: true,
      useRunAndBunAi: false,
      safety: 'any',
      beamWidth: 3,
      availableItems: [],
    };
    const plan = buildFullAutoPlanAtSafety(input, 300, new Map(), new Map());
    expect(plan.outcome).not.toBe('no-ko');
    expect(
      plan.actions
        .filter(
          (action) => action.type === 'switch' && action.actor === 'attacker',
        )
        .map((action) => action.type === 'switch' && action.targetPokemonId),
    ).toEqual(['flying', 'ground']);
    const results = buildBattlePlanResults({
      ...input,
      attacker: attackerRoster[0].combatant,
      defender: defender.combatant,
      actions: plan.actions,
    });
    const flyingSwitch = results.find(
      (step) =>
        step.action.type === 'switch' &&
        step.action.actor === 'attacker' &&
        step.action.targetPokemonId === 'flying',
    );
    expect(
      results
        .filter(
          (step) =>
            step.action.type === 'move' &&
            step.action.actor === 'defender' &&
            !step.action.move.skipped,
        )
        .map((step) => [
          step.action.type === 'move' && step.action.move.name,
          step.attackerHp.min,
        ]),
    ).toEqual([
      ['Earthquake', flyingSwitch?.attackerHp.min],
      ['Thunderbolt', 1],
    ]);
    expect(results.at(-1)?.defenderHp.max).toBe(0);
    expect(
      results.every((step) => !step.error && step.attackerHp.min > 0),
    ).toBe(true);
    expect(plan.estimatedFaintProbability).toBe(0);
    const strict = buildFullAutoPlanAtSafety(
      { ...input, safety: 'no-death' },
      300,
      new Map(),
      new Map(),
    );
    expect(strict.outcome).toBe('no-ko');
  });

  it('accepts a safe switch when residual damage defeats the opponent', () => {
    const base = createInput(['Splash'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
      item: undefined,
      currentHp: 1,
      status: 'psn',
    });
    const attackerRoster: BattlePlanRosterEntry[] = [
      {
        ...base.attackerRoster[0],
        combatant: { ...base.attacker, currentHp: 1, item: undefined },
      },
      {
        ...base.attackerRoster[0],
        id: 'ghost',
        label: 'Gengar',
        combatant: {
          ...base.attacker,
          name: 'Gengar',
          species: 'Gengar',
          types: ['Ghost', 'Poison'],
          ability: undefined,
          item: undefined,
        },
      },
    ];
    const input: FullAutoPlanInput = {
      generation: 9,
      field: base.field,
      attackerRoster,
      defenderRoster: base.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      lockStartingAttacker: true,
      useRunAndBunAi: false,
      safety: 'no-death',
      beamWidth: 3,
      availableItems: [],
    };
    const plan = buildFullAutoPlanAtSafety(input, 300, new Map(), new Map());
    expect(plan.outcome).toBe('guaranteed-ko');
    expect(plan.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'switch', targetPokemonId: 'ghost' }),
      ]),
    );
    const results = buildBattlePlanResults({
      ...input,
      attacker: attackerRoster[0].combatant,
      defender: base.defender,
      actions: plan.actions,
    });
    expect(results.at(-1)?.defenderHp.max).toBe(0);
    expect(
      results.every((step) => !step.error && step.attackerHp.min > 0),
    ).toBe(true);
  });

  it('only reuses a counter when its remaining HP survives the next matchup', () => {
    const base = createInput(['Thunderbolt'], ['Quick Attack'], {
      species: 'Magikarp',
      types: ['Water'],
      level: 50,
      ability: 'Swift Swim',
      item: undefined,
      currentHp: 10,
    });
    const attacker = { ...base.attacker, item: undefined };
    const damage = buildBattleCalcBreakdowns({
      generation: 9,
      field: base.field,
      attacker: base.defender,
      defender: attacker,
      moves: base.defenderMoves,
    })[0].details!.possibleDamage;
    const minDamage = damage[0];
    const maxDamage = damage.at(-1)!;
    expect(2 * minDamage).toBeGreaterThan(maxDamage);
    const planAtHp = (currentHp: number) =>
      buildFullAutoPlanAtSafety(
        {
          generation: 9,
          field: base.field,
          attackerRoster: [
            {
              ...base.attackerRoster[0],
              combatant: { ...attacker, currentHp },
            },
          ],
          defenderRoster: [
            base.defenderRoster[0],
            { ...base.defenderRoster[0], id: 'second' },
          ],
          attackerRosterId: 'a',
          defenderRosterId: 'd',
          lockStartingAttacker: true,
          useRunAndBunAi: false,
          safety: 'no-death',
          beamWidth: 3,
          availableItems: [],
        },
        300,
        new Map(),
        new Map(),
      );
    const insufficient = planAtHp(2 * minDamage);
    const sufficient = planAtHp(2 * maxDamage + 1);
    expect(insufficient.outcome).toBe('no-ko');
    expect(insufficient.remainingOpponentIds).toEqual(['second']);
    expect(sufficient.outcome).toBe('guaranteed-ko');
    expect(sufficient.remainingOpponentIds).toEqual([]);
  });

  it('prefers a faster safe knockout over preserving HP for its own sake', () => {
    const base = createInput(['Double-Edge', 'Tackle'], ['Splash'], {
      species: 'Blissey',
      types: ['Normal'],
      ability: 'Natural Cure',
      item: undefined,
    });
    const attacker = {
      ...base.attacker,
      species: 'Snorlax',
      types: ['Normal'] as const,
      ability: 'Immunity',
      item: undefined,
    };
    const damage = buildBattleCalcBreakdowns({
      generation: 9,
      field: base.field,
      attacker,
      defender: base.defender,
      moves: base.attackerMoves,
    });
    const targetHp = damage[1].details!.possibleDamage.at(-1)! + 1;
    expect(damage[0].details!.possibleDamage[0]).toBeGreaterThanOrEqual(
      targetHp,
    );
    const defender = {
      ...base.defenderRoster[0],
      combatant: { ...base.defender, currentHp: targetHp },
    };
    const plan = buildFullAutoPlanAtSafety(
      {
        generation: 9,
        field: base.field,
        attackerRoster: [{ ...base.attackerRoster[0], combatant: attacker }],
        defenderRoster: [defender],
        attackerRosterId: 'a',
        defenderRosterId: 'd',
        lockStartingAttacker: true,
        useRunAndBunAi: false,
        safety: 'no-death',
        beamWidth: 3,
        availableItems: [],
      },
      300,
      new Map(),
      new Map(),
    );
    expect(plan.outcome).toBe('guaranteed-ko');
    expect(plan.turns).toBe(1);
    expect(plan.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'move',
          actor: 'attacker',
          move: expect.objectContaining({ name: 'Double-Edge' }),
        }),
      ]),
    );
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

  it('reports a budget-limited partial battle as incomplete', () => {
    const input = createInput(['Thunderbolt'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
      currentHp: 1,
    });
    const plan = buildFullAutoPlanAtSafety(
      {
        generation: input.generation,
        field: input.field,
        attackerRoster: input.attackerRoster,
        defenderRoster: [
          input.defenderRoster[0],
          { ...input.defenderRoster[0], id: 'd2' },
        ],
        attackerRosterId: input.attackerRosterId,
        defenderRosterId: input.defenderRosterId,
        lockStartingAttacker: true,
        useRunAndBunAi: false,
        safety: 'no-death',
        beamWidth: 1,
      },
      1,
      new Map(),
      new Map(),
    );
    expect(plan.actions.length).toBeGreaterThan(0);
    expect(plan.outcome).toBe('no-ko');
    expect(plan.remainingOpponentIds).toEqual(['d2']);
    expect(plan.safetyTierAchieved).toBeUndefined();
    expect(plan.notes).toContain(
      'Incomplete plan: 1 opponent remains undefeated.',
    );
    expect(plan.notes.some((note) => note.includes('node budget'))).toBe(true);
  });

  it('does not claim a complete Camper Gavi win when its search is cut short', () => {
    const input = camperGavi;
    const plan = buildFullAutoPlanAtSafety(input, 1, new Map(), new Map());
    const lead = input.attackerRoster.find(
      (entry) => entry.id === plan.startingAttackerId,
    )!;
    const defender = input.defenderRoster.find(
      (entry) => entry.id === input.defenderRosterId,
    )!;
    const results = buildBattlePlanResults({
      ...input,
      attacker: lead.combatant,
      defender: defender.combatant,
      attackerRosterId: lead.id,
      actions: plan.actions,
    });
    const defeated = new Set<string>();
    let activeDefenderId = defender.id;
    for (const step of results) {
      expect(step.error).toBeUndefined();
      if (step.action.actor === 'defender' && step.action.type === 'switch') {
        activeDefenderId = step.action.targetPokemonId;
      }
      if (step.defenderHp.max === 0) defeated.add(activeDefenderId);
    }

    expect(plan.outcome).toBe('no-ko');
    expect(plan.safetyTierAchieved).toBeUndefined();
    expect(plan.remainingOpponentIds).toEqual(
      input.defenderRoster
        .filter((entry) => !defeated.has(entry.id))
        .map((entry) => entry.id),
    );
    expect(plan.remainingOpponentIds?.length).toBeGreaterThan(0);
  }, 20_000);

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
    const planWithPartySize = (
      partySize: number,
      beamWidth = 3,
      boxRecord?: { hp: { min: number; max: number } },
    ) => {
      const party = Array.from({ length: partySize }, (_, index) => ({
        ...weak.attackerRoster[0],
        id: `party-${index}`,
        source: 'party',
      }));
      const attackerRoster = [
        ...party,
        { ...strong.attackerRoster[0], id: 'box', source: 'box' },
      ];
      const initialPartyState = Object.fromEntries([
        ...party.map((entry) => [
          entry.id,
          {
            hp: { min: 31, max: 31 },
            maxHp: 31,
            item: weak.attacker.item,
            itemState: 'held' as const,
          },
        ]),
        ...(boxRecord
          ? [['box', { ...boxRecord, itemState: 'held' as const }]]
          : []),
      ]);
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
    // A box Pokémon that has not fought carries an empty 0 HP record; it is not fainted.
    expect(
      planWithPartySize(5, 3, { hp: { min: 0, max: 0 } }).actions.some(
        (action) =>
          action.type === 'switch' &&
          action.actor === 'attacker' &&
          action.targetPokemonId === 'box',
      ),
    ).toBe(true);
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

  it('does not equip a damage item for extra chip that changes no knockout', () => {
    const input = createInput(['Tackle'], [], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
      level: 10,
      currentHp: 1,
      item: undefined,
    });
    const attacker = {
      ...input.attacker,
      species: 'Lombre',
      types: ['Water', 'Grass'] as const,
      ability: 'Swift Swim',
      level: 50,
      item: undefined,
    };
    const futureOpponent = {
      ...input.defenderRoster[0],
      id: 'future',
      combatant: {
        ...input.defender,
        species: 'Blissey',
        types: ['Normal'] as const,
        ability: 'Natural Cure',
        level: 100,
        currentHp: 0,
      },
    };
    const futureInput = {
      ...input,
      attacker,
      defender: futureOpponent.combatant,
      attackerRoster: [{ ...input.attackerRoster[0], combatant: attacker }],
      defenderRoster: [futureOpponent],
      defenderRosterId: futureOpponent.id,
    };
    const [withoutItem] = planSegment(futureInput, [undefined]);
    const [withScarf] = planSegment(futureInput, ['Silk Scarf']);
    expect(withoutItem.outcome).toBe('no-ko');
    expect(withScarf.outcome).toBe('no-ko');
    expect(withScarf.line.results.at(-1)!.defenderHp.max).toBeLessThan(
      withoutItem.line.results.at(-1)!.defenderHp.max,
    );
    const plan = buildFullAutoPlan({
      generation: 9,
      field: input.field,
      attackerRoster: [{ ...input.attackerRoster[0], combatant: attacker }],
      defenderRoster: input.defenderRoster,
      futureDefenderRoster: [futureOpponent],
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
      availableItems: [{ name: 'Silk Scarf', quantity: 1 }],
      beamWidth: 1,
    });
    expect(plan.outcome).not.toBe('no-ko');
    expect(plan.itemChanges).toEqual({});
  });

  it('equips a damage item when it saves a turn to knock out the opponent', () => {
    const input = createInput(['Tackle'], [], {
      species: 'Blissey',
      types: ['Normal'],
      ability: 'Natural Cure',
      level: 50,
      item: undefined,
    });
    const attacker = { ...input.attacker, level: 50, item: undefined };
    const boosted = buildBattleCalcBreakdowns({
      generation: 9,
      attacker: { ...attacker, item: 'Silk Scarf' },
      defender: input.defender,
      field: input.field,
      moves: [move('Tackle')],
    })[0].details!.possibleDamage[0];
    const unboosted = buildBattleCalcBreakdowns({
      generation: 9,
      attacker,
      defender: input.defender,
      field: input.field,
      moves: [move('Tackle')],
    })[0].details!.possibleDamage[0];
    expect(boosted).toBeGreaterThan(unboosted);
    const defender = { ...input.defender, currentHp: boosted };
    const plan = buildFullAutoPlan({
      generation: 9,
      field: input.field,
      attackerRoster: [{ ...input.attackerRoster[0], combatant: attacker }],
      defenderRoster: [{ ...input.defenderRoster[0], combatant: defender }],
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
      availableItems: [{ name: 'Silk Scarf', quantity: 1 }],
      beamWidth: 1,
    });
    expect(plan.itemChanges).toEqual({ a: 'Silk Scarf' });
    expect(plan.outcome).not.toBe('no-ko');
    expect(
      plan.actions.filter(
        (action) => action.type === 'move' && action.actor === 'attacker',
      ),
    ).toHaveLength(1);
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

  it('gives a bag item to a Pokémon with an empty slot between fights', () => {
    const input = createInput(['Tackle'], ['Tackle'], {
      species: 'Magikarp',
      types: ['Water'],
      ability: 'Swift Swim',
      level: 10,
      item: undefined,
    });
    const attacker = { ...input.attacker, item: undefined, level: 10 };
    const attackerRoster = [
      { ...input.attackerRoster[0], combatant: attacker },
    ];
    const initialPartyState = {
      a: {
        hp: { min: 10, max: 10 },
        maxHp: 32,
        itemState: 'held' as const,
      },
    };
    const plan = buildFullAutoPlan({
      generation: 9,
      field: input.field,
      attackerRoster,
      defenderRoster: input.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      initialPartyState,
      lockStartingAttacker: true,
      useRunAndBunAi: false,
      availableItems: [{ name: 'Oran Berry', quantity: 1 }],
    });
    expect(plan.itemChanges).toEqual({ a: 'Oran Berry' });
    expect(() =>
      buildBattlePlanResults({
        generation: 9,
        attacker: { ...attacker, item: 'Oran Berry' },
        defender: input.defender,
        field: input.field,
        actions: plan.actions,
        attackerRoster: [
          {
            ...attackerRoster[0],
            combatant: { ...attacker, item: 'Oran Berry' },
          },
        ],
        defenderRoster: input.defenderRoster,
        attackerRosterId: 'a',
        defenderRosterId: 'd',
        initialPartyState,
      }),
    ).not.toThrow();
  });

  it('offers a partial chip line that leaves the opponent alive only when requested', () => {
    const input = createInput(['Tackle'], ['Tackle'], { level: 100 });
    const attacker = { ...input.attacker, level: 100 };
    const base = {
      ...input,
      attacker,
      attackerRoster: [{ ...input.attackerRoster[0], combatant: attacker }],
    };
    expect(
      planSegment(base, [undefined], undefined, 3).some((c) => c.chip),
    ).toBe(false);
    const chips = planSegment(
      { ...base, allowChip: true },
      [undefined],
      undefined,
      3,
    ).filter((c) => c.chip);
    expect(chips).toHaveLength(1);
    expect(chips[0]!.line.results.at(-1)!.defenderHp.max).toBeGreaterThan(0);
  });

  it.each(['no-death', 'crit-safe'] as const)(
    'offers a safe chip line after the first turn at %s safety',
    (safety) => {
      const input = createInput(['Tackle'], ['Tackle'], { level: 100 });
      const attacker = { ...input.attacker, level: 100 };
      const base = {
        ...input,
        attacker,
        attackerRoster: [{ ...input.attackerRoster[0], combatant: attacker }],
        attackerFirstTurnOut: false,
        allowChip: true,
        safety,
      };
      const chips = planSegment(base, [undefined], undefined, 3).filter(
        (candidate) => candidate.chip,
      );
      expect(chips).toHaveLength(1);
      expect(chips[0]!.conditionalPlan?.responses).toHaveLength(1);
      expect(chips[0]!.line.results.at(-1)!.defenderHp.min).toBeGreaterThan(0);
      expect(
        chips[0]!.line.results.every((step) => step.attackerHp.min > 0),
      ).toBe(true);
    },
  );

  it('does not offer a strict chip line when an opponent response can cause a faint', () => {
    const input = createInput(['Tackle'], ['Tackle'], { level: 100 });
    const attacker = { ...input.attacker, level: 100, currentHp: 1 };
    const chips = planSegment(
      {
        ...input,
        attacker,
        attackerRoster: [{ ...input.attackerRoster[0], combatant: attacker }],
        allowChip: true,
        safety: 'no-death',
      },
      [undefined],
      undefined,
      3,
    ).filter((candidate) => candidate.chip);
    expect(chips).toHaveLength(0);
  });

  it('chips before switching to a priority attacker for a safe knockout', () => {
    const input = createInput(['Tackle'], ['Tackle'], {
      level: 100,
      currentHp: 70,
      item: undefined,
    });
    const lead = {
      ...input.attacker,
      level: 100,
      currentHp: 40,
      item: undefined,
    };
    const finisher = {
      ...input.attacker,
      level: 100,
      currentHp: 55,
      item: undefined,
      moves: ['Extreme Speed'],
    };
    const attackerRoster: BattlePlanRosterEntry[] = [
      { ...input.attackerRoster[0], source: 'party', combatant: lead },
      {
        ...input.attackerRoster[0],
        id: 'b',
        source: 'party',
        combatant: finisher,
        moves: [move('Extreme Speed')],
      },
    ];
    const plan = buildFullAutoPlanAtSafety({
      generation: 9,
      field: input.field,
      attackerRoster,
      defenderRoster: input.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      lockStartingAttacker: true,
      useRunAndBunAi: false,
      safety: 'no-death',
      beamWidth: 3,
    });
    const switchIndex = plan.actions.findIndex(
      (action) =>
        action.actor === 'attacker' &&
        action.type === 'switch' &&
        action.targetPokemonId === 'b',
    );
    expect(switchIndex).toBeGreaterThan(0);
    expect(plan.actions.slice(0, switchIndex)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actor: 'attacker',
          type: 'move',
          move: expect.objectContaining({ name: 'Tackle' }),
        }),
      ]),
    );
    const results = buildBattlePlanResults({
      generation: 9,
      field: input.field,
      attacker: lead,
      defender: input.defender,
      attackerRoster,
      defenderRoster: input.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      actions: plan.actions,
    });
    expect(results.at(-1)?.defenderHp.max).toBe(0);
    expect(
      results.every((step) => !step.error && step.attackerHp.min > 0),
    ).toBe(true);
  });

  it('considers a chip switch even when another safe answer exists', () => {
    const input = createInput(['Tackle'], ['Tackle'], {
      level: 100,
      currentHp: 70,
      item: undefined,
    });
    const lead = { ...input.attacker, level: 100, currentHp: 90 };
    const finisher = { ...lead, moves: ['Extreme Speed'] };
    const incoming = buildBattleCalcBreakdowns({
      generation: 9,
      attacker: input.defender,
      defender: lead,
      field: input.field,
      moves: input.defenderMoves,
    })[0].details!.possibleDamage.at(-1)!;
    const chip = { ...lead, currentHp: incoming * 2 + 1, moves: ['Constrict'] };
    const roster: BattlePlanRosterEntry[] = [
      { ...input.attackerRoster[0], combatant: lead },
      {
        ...input.attackerRoster[0],
        id: 'b',
        combatant: finisher,
        moves: [move('Extreme Speed')],
      },
      {
        ...input.attackerRoster[0],
        id: 'c',
        combatant: chip,
        moves: [move('Constrict')],
      },
    ];
    const plan = buildFullAutoPlanAtSafety({
      ...input,
      attackerRoster: roster,
      lockStartingAttacker: true,
      safety: 'no-death',
      beamWidth: 3,
    });
    expect(plan.answerSets?.d).toContain('b');
    expect(plan.answerSets?.d).not.toContain('c');
    expect(plan.decisionTrace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          decision: 'matchup against Defender',
          option: expect.stringContaining('(c) (switch)'),
        }),
      ]),
    );
  });

  it('considers chip after a completed turn in whole-battle search', () => {
    const input = createInput(['Tackle'], ['Tackle'], { level: 100 });
    const attacker = { ...input.attacker, level: 100 };
    const attackerRoster = [
      { ...input.attackerRoster[0], source: 'party', combatant: attacker },
      {
        ...input.attackerRoster[0],
        id: 'b',
        source: 'party',
        combatant: attacker,
      },
    ];
    const history: BattlePlanAction[] = [
      {
        id: 'attacker-1',
        actor: 'attacker',
        type: 'move',
        move: move('Tackle'),
      },
      {
        id: 'defender-1',
        actor: 'defender',
        type: 'move',
        move: move('Tackle'),
      },
      { id: 'end-1', actor: 'attacker', type: 'end-turn' },
    ];
    const plan = buildFullAutoPlanAtSafety({
      generation: 9,
      field: input.field,
      attackerRoster,
      defenderRoster: input.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
      safety: 'no-death',
      beamWidth: 3,
      continuationActions: history,
    });
    expect(plan.decisionTrace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          decision: expect.stringContaining('matchup against'),
          option: expect.stringContaining('(a); chip'),
        }),
      ]),
    );
  });

  it('matches serial results when independent loadout trials finish out of order', async () => {
    const base = createInput(['Tackle'], ['Tackle'], {
      item: undefined,
      level: 10,
      currentHp: 10,
    });
    const attacker = {
      ...base.attacker,
      item: undefined,
      level: 10,
      currentHp: 10,
    };
    const input: FullAutoPlanInput = {
      generation: 9,
      field: base.field,
      attackerRoster: [
        { ...base.attackerRoster[0]!, source: 'party', combatant: attacker },
        {
          ...base.attackerRoster[0]!,
          id: 'b',
          source: 'party',
          combatant: { ...attacker, name: 'Second attacker' },
        },
      ],
      defenderRoster: base.defenderRoster,
      attackerRosterId: 'a',
      defenderRosterId: 'd',
      useRunAndBunAi: false,
      beamWidth: 1,
      searchNodeBudget: 600,
      availableItems: [
        { name: 'Oran Berry', quantity: 1 },
        { name: 'Silk Scarf', quantity: 1 },
      ],
    };
    const serial = buildFullAutoPlan(input);
    const completionOrder: number[] = [];
    const commitOrder: number[] = [];
    const trialBudgets: number[] = [];
    const runner: OrderedFullBattleTrialRunner = async (
      trials,
      _input,
      budget,
      _choices,
      _estimatedTrialDurationMs,
      evaluateTrial,
      onStarted,
      onOrderedResult,
    ) => {
      trialBudgets.push(budget);
      const evaluated = await Promise.all(
        trials.map(
          (trial) =>
            new Promise<{
              trial: (typeof trials)[number];
              plan: ReturnType<typeof buildFullAutoPlan>;
            }>((resolve) => {
              onStarted(trial);
              setTimeout(
                () => {
                  const plan = evaluateTrial(trial);
                  completionOrder.push(trial.sequence);
                  resolve({ trial, plan });
                },
                (trials.length - trial.sequence + 1) * 40,
              );
            }),
        ),
      );
      evaluated
        .sort((a, b) => a.trial.sequence - b.trial.sequence)
        .forEach(({ trial, plan }) => {
          commitOrder.push(trial.sequence);
          onOrderedResult(trial, plan);
        });
      return undefined;
    };
    const progress: { completed: number; skipped: number }[] = [];
    const parallel = await buildFullAutoPlanParallel(
      input,
      runner,
      ({ completed, skipped }) => progress.push({ completed, skipped }),
    );

    expect(completionOrder.length).toBeGreaterThan(1);
    expect(trialBudgets).toEqual([600]);
    expect(completionOrder[0]).toBeGreaterThan(completionOrder.at(-1)!);
    expect(commitOrder).toEqual([...commitOrder].sort((a, b) => a - b));
    expect(
      progress.every(
        (current, index) =>
          index === 0 ||
          (current.completed >= progress[index - 1]!.completed &&
            current.skipped >= progress[index - 1]!.skipped),
      ),
    ).toBe(true);
    expect(normalizeGeneratedActionIds(parallel)).toEqual(
      normalizeGeneratedActionIds(serial),
    );
  });
});
