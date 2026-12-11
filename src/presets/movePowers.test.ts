import { describe, expect, it } from 'vitest';
import { buildBattleCalcBreakdowns } from '../adapters/battleCalc';
import { buildBattlePlanResults } from '../adapters/battlePlan';
import { predictAiGraph } from '../adapters/runAndBunAi';
import { buildMoveCatalog } from '../components/combatant/moves/moveCatalog';
import { createMoveDraft } from '../components/combatant/moves/moveDraft';
import { createBattleFieldDraft } from '../components/combatant/shared/battleFieldDraft';
import { createTeamDraft } from '../components/combatant/shared/combatantDraft';
import {
  movePowerMap,
  RUN_AND_BUN_MOVE_POWERS,
  validateMovePowerEntries,
} from './movePowers';

describe('move power overrides', () => {
  it('validates names, ranges and duplicate moves per generation', () => {
    expect(
      validateMovePowerEntries([
        { generation: 9, move: 'mega drain', basePower: 60 },
      ]).entries,
    ).toEqual([{ generation: 9, move: 'Mega Drain', basePower: 60 }]);
    expect(
      validateMovePowerEntries([
        { generation: 9, move: 'Mega Drain', basePower: 60 },
        { generation: 9, move: 'MEGA DRAIN', basePower: 40 },
        { generation: 9, move: 'Protect', basePower: 30 },
        { generation: 9, move: 'Tackle', basePower: -1 },
        { generation: 9, move: 'Unknown Move', basePower: 30 },
      ]).messages,
    ).toHaveLength(4);
    expect(validateMovePowerEntries(RUN_AND_BUN_MOVE_POWERS).messages).toEqual(
      [],
    );
  });

  it('matches the Lombre screenshot in damage, planner and move catalog without altering standard rules', () => {
    const team = createTeamDraft(9);
    const attacker = {
      ...team.attacker,
      name: 'Lombre',
      species: 'Lombre',
      level: 17,
      nature: 'Jolly',
      ability: 'Rain Dish',
      item: 'Oran Berry',
      ivs: { hp: 2, atk: 26, def: 7, spa: 8, spd: 26, spe: 24 },
    };
    const defender = {
      ...team.defender,
      name: 'Palpitoad',
      species: 'Palpitoad',
      level: 14,
      nature: 'Modest',
      ability: 'Swift Swim',
      item: 'Lum Berry',
    };
    const move = createMoveDraft('Mega Drain');
    const standardField = createBattleFieldDraft(9);
    const powers = movePowerMap(RUN_AND_BUN_MOVE_POWERS, 9);
    const field = { ...standardField, moveBasePowers: powers };
    const calc = (battleField: typeof field | typeof standardField) =>
      buildBattleCalcBreakdowns({
        generation: 9,
        attacker,
        defender,
        field: battleField,
        moves: [move],
      })[0];
    expect(calc(standardField).details?.possibleDamage).toEqual([36, 40, 48]);
    expect(calc(field).details?.allDamageRolls).toEqual([
      52, 52, 52, 52, 52, 52, 60, 60, 60, 60, 60, 60, 60, 60, 60, 64,
    ]);
    expect(
      buildMoveCatalog(9, powers).find((option) => option.name === 'Mega Drain')
        ?.basePower,
    ).toBe(60);
    expect(
      buildMoveCatalog(9).find((option) => option.name === 'Mega Drain')
        ?.basePower,
    ).toBe(40);
    const [step] = buildBattlePlanResults({
      generation: 9,
      attacker,
      defender,
      field,
      actions: [{ id: 'hit', actor: 'attacker', type: 'move', move }],
    });
    expect(step.damage).toEqual({ min: 52, max: 64 });
    const prediction = (
      battleField: typeof field | typeof standardField,
      cacheDamageBreakdowns = false,
    ) =>
      predictAiGraph(
        {
          generation: 9,
          ai: attacker,
          player: defender,
          field: battleField,
          aiHp: 47,
          playerHp: 49,
          aiMoves: ['Mega Drain', 'Fake Out'],
          playerMoves: ['Tackle'],
          firstTurnOut: true,
        },
        { cacheDamageBreakdowns },
      );
    expect(prediction(field)).not.toEqual(prediction(standardField));
    expect(prediction(standardField, true)).toEqual(prediction(standardField));
    expect(prediction(field, true)).toEqual(prediction(field));
    expect(prediction(standardField, true)).toEqual(prediction(standardField));
    expect(calc(standardField).details?.possibleDamage).toEqual([36, 40, 48]);
  });
});
