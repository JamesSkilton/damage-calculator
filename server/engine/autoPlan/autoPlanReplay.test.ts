import { expect, it } from 'vitest';
import { camperGavi } from 'test-fixtures/camperGavi';
import { buildFullAutoPlan } from './autoPlanWholeBattle';
import { replayReferenceLine } from './autoPlanReplay';

it('accepts a line the planner itself produced', () => {
  const input = {
    ...camperGavi,
    attackerRoster: camperGavi.attackerRoster.slice(0, 2),
    defenderRoster: camperGavi.defenderRoster.slice(0, 1),
    availableItems: [],
    beamWidth: 1,
    safety: 'no-death' as const,
  };
  const plan = buildFullAutoPlan(input);
  expect(plan.outcome).toBe('guaranteed-ko');

  const report = replayReferenceLine(
    { ...input, attackerRosterId: plan.startingAttackerId! },
    plan.actions,
  );

  expect(report.remainingOpponents).toEqual([]);
  const responses = report.turns.flatMap((turn) => turn.responses);
  expect(responses.length).toBeGreaterThan(0);
  expect(
    responses.filter((response) => response.considered && response.failure),
  ).toEqual([]);
});

it('names the response that a line does not survive', () => {
  const attacker = camperGavi.attackerRoster[0]!;
  const input = {
    ...camperGavi,
    attackerRoster: [
      { ...attacker, combatant: { ...attacker.combatant, currentHp: 1 } },
    ],
    defenderRoster: camperGavi.defenderRoster.slice(0, 1),
    safety: 'no-death' as const,
  };
  const opponentMove = input.defenderRoster[0]!.moves[0]!;

  const report = replayReferenceLine(input, [
    {
      id: 'opponent',
      actor: 'defender',
      type: 'move',
      move: opponentMove,
    },
    {
      id: 'player',
      actor: 'attacker',
      type: 'move',
      move: attacker.moves[0]!,
    },
    { id: 'end', actor: 'attacker', type: 'end-turn' },
  ]);

  expect(report.turns[0]!.responses).toContainEqual(
    expect.objectContaining({
      move: opponentMove.name,
      inLine: true,
      failure: expect.stringContaining('faints'),
    }),
  );
});
