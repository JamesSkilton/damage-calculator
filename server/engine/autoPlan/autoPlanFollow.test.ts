import { expect, it } from 'vitest';
import { camperGavi } from 'test-fixtures/camperGavi';
import { buildFullAutoPlanAtSafety } from './autoPlanBattleSearch';
import { evaluateCase } from './autoPlanCases';
import { checkLineDecisions } from './autoPlanCheckpoints';
import { createLineFollower, followLine } from './autoPlanFollow';
import { buildFullAutoPlan } from './autoPlanWholeBattle';
import type { FullAutoPlanInput } from './autoPlan.types';

const attacker = camperGavi.attackerRoster[0]!;
const input: FullAutoPlanInput = {
  ...camperGavi,
  attackerRoster: camperGavi.attackerRoster.slice(0, 2),
  defenderRoster: camperGavi.defenderRoster.slice(0, 1),
  availableItems: [],
  beamWidth: 1,
  safety: 'no-death',
};
const search = (searchInput: FullAutoPlanInput) =>
  buildFullAutoPlanAtSafety(searchInput, 500, new Map(), new Map());

it('reports a line the search itself finds as kept', () => {
  const plan = search(input);
  const follower = createLineFollower(
    plan.actions,
    plan.startingAttackerId!,
    (id) => id,
  );

  followLine(follower, () => search(input));

  expect(follower.steps.length).toBeGreaterThan(0);
  expect(follower.report().kept).toBe(follower.steps.length);
});

it('checks each decision from the position the line reached', () => {
  const plan = search(input);
  const lead = { ...input, attackerRosterId: plan.startingAttackerId! };

  const checks = checkLineDecisions(lead, plan.actions, 500);

  expect(checks.length).toBeGreaterThan(1);
  expect(checks.filter((check) => !check.kept)).toEqual([]);
});

it('does not claim to assess a move that was not recorded', () => {
  const checks = checkLineDecisions(
    input,
    [
      {
        id: 'move',
        actor: 'attacker',
        type: 'move',
        move: { ...attacker.moves[0]!, name: '' },
      },
    ],
    500,
  );

  expect(checks).toEqual([
    expect.objectContaining({ unspecified: true, kept: false, notes: [] }),
  ]);
});

it('marks a saved line as matched when the planner reproduces it', () => {
  const plan = buildFullAutoPlan(input);

  expect(
    evaluateCase(
      { ...input, attackerRosterId: plan.startingAttackerId! },
      plan.actions,
    ),
  ).toEqual({ found: true, matched: true });
});

it('does not match a saved line that omits a later planner decision', () => {
  const plan = buildFullAutoPlan(input);
  const steps = plan.actions.filter(
    (action) =>
      action.actor === 'attacker' &&
      (action.type === 'move' || action.type === 'switch'),
  );
  expect(steps.length).toBeGreaterThan(1);
  const shortened = plan.actions.slice(0, plan.actions.indexOf(steps[1]!));

  expect(
    evaluateCase(
      { ...input, attackerRosterId: plan.startingAttackerId! },
      shortened,
    ),
  ).toEqual({ found: true, matched: false });
});

it('does not search the fallback tier when evaluating a no-death case', () => {
  const doomed = {
    ...input,
    attackerRoster: [
      { ...attacker, combatant: { ...attacker.combatant, currentHp: 1 } },
    ],
  };
  const messages: string[] = [];

  const result = evaluateCase(doomed, [], ({ message }) =>
    messages.push(message),
  );

  expect(result.found).toBe(false);
  expect(messages.some((message) => message.startsWith('Less risk,'))).toBe(
    true,
  );
  expect(messages.some((message) => message.startsWith('Risk,'))).toBe(false);
});

it('says why the search dropped a decision', () => {
  const doomed = {
    ...input,
    attackerRoster: [
      { ...attacker, combatant: { ...attacker.combatant, currentHp: 1 } },
    ],
  };
  const follower = createLineFollower(
    [
      {
        id: 'move',
        actor: 'attacker',
        type: 'move',
        move: attacker.moves[0]!,
      },
    ],
    doomed.attackerRosterId,
    (id) => id,
  );

  followLine(follower, () => search(doomed));

  const { kept, notes } = follower.report();
  expect(kept).toBe(0);
  expect(notes.get(0)?.size).toBeGreaterThan(0);
});
