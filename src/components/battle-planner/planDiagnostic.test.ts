import { expect, it } from 'vitest';
import { buildFullAutoPlanAtSafety } from 'adapters/autoPlan/autoPlanBattleSearch';
import type { AutoPlanBeamPruning } from 'adapters/autoPlan/autoPlan.types';
import { camperGavi } from 'adapters/fixtures/camperGavi';
import { formatPlanDiagnostic } from './planDiagnostic';

it('summarizes actual beam pruning with comparable coverage and costs', () => {
  const input = {
    ...camperGavi,
    attackerRoster: camperGavi.attackerRoster.slice(0, 3),
    defenderRoster: camperGavi.defenderRoster.slice(0, 2),
    beamWidth: 3,
    safety: 'any' as const,
  };
  const result = buildFullAutoPlanAtSafety(input, 100, new Map(), new Map());
  const trace = result.decisionTrace ?? [];
  const pruned = trace.filter((entry) => entry.beamPruning);
  const generate = (includeDetails: boolean) =>
    JSON.parse(
      formatPlanDiagnostic({
        input,
        attacker: input.attackerRoster[0].combatant,
        defender: input.defenderRoster[0].combatant,
        actions: [],
        results: [],
        attempt: { input, status: 'completed', result },
        includeDetails,
      }),
    ) as {
      lastAutoPlan: {
        rosterLabels: Record<string, string>;
        result: {
          beamPruningSummary: {
            count: number;
            option: string;
            example: AutoPlanBeamPruning;
          }[];
          decisionTrace?: typeof trace;
        };
      };
    };

  const compact = generate(false).lastAutoPlan;
  expect(pruned.length).toBeGreaterThan(0);
  expect(compact.result.decisionTrace).toBeUndefined();
  expect(
    compact.result.beamPruningSummary.reduce((n, group) => n + group.count, 0),
  ).toBe(pruned.length);
  const diggersby = compact.result.beamPruningSummary.find(
    (group) =>
      group.option.includes('Diggersby') &&
      group.example.cause === 'beam-capacity',
  );
  expect(diggersby).toBeDefined();
  const beam = diggersby!.example;
  expect(beam).toMatchObject({
    safety: 'any',
    width: 3,
    step: 1,
    candidate: {
      leadId: 'player-0',
      defenderId: 'opponent-0',
      cost: { uncoveredOpponents: expect.any(Number) },
      estimatedPartyIds: expect.arrayContaining(['player-0']),
      counterCoverage: expect.arrayContaining([
        expect.objectContaining({ defenderId: 'opponent-1' }),
      ]),
    },
    comparison: { cost: { uncoveredOpponents: expect.any(Number) } },
  });
  expect(compact.rosterLabels['player-0']).toBe('Diggersby');
  expect(compact.rosterLabels['opponent-1']).toBe('Ponyta · Camper Gavi');
  expect(beam.capacity?.candidateRank).toBeGreaterThan(0);
  expect(beam.capacity?.retained).toHaveLength(3);
  expect(beam.capacity?.retained[0].leadId).toBe(beam.comparison?.leadId);
  expect(
    compact.result.beamPruningSummary.some(
      (group) => group.example.cause === 'dominated',
    ),
  ).toBe(true);
  expect(generate(true).lastAutoPlan.result.decisionTrace).toEqual(trace);
});

it('includes width-one lead rankings in the compact summary', () => {
  const input = {
    ...camperGavi,
    attackerRoster: camperGavi.attackerRoster.slice(0, 3),
    defenderRoster: camperGavi.defenderRoster.slice(0, 2),
    beamWidth: 1,
    safety: 'any' as const,
  };
  const result = buildFullAutoPlanAtSafety(input, 100, new Map(), new Map());
  const diagnostic = JSON.parse(
    formatPlanDiagnostic({
      input,
      attacker: input.attackerRoster[0].combatant,
      defender: input.defenderRoster[0].combatant,
      actions: [],
      results: [],
      attempt: { input, status: 'completed', result },
      includeDetails: false,
    }),
  ) as {
    lastAutoPlan: {
      result: {
        leadSelectionSummary: {
          example: {
            candidateId: string;
            selectedId: string;
            candidateCost: number[];
            selectedCost: number[];
          };
        }[];
      };
    };
  };
  const selections = diagnostic.lastAutoPlan.result.leadSelectionSummary;
  expect(selections).toHaveLength(3);
  const selected = selections.find(
    ({ example }) => example.candidateId === example.selectedId,
  );
  expect(selected?.example.selectedId).toBe(result.startingAttackerId);
  expect(selected?.example.candidateCost).toEqual(
    selected?.example.selectedCost,
  );
  expect(selected?.example.candidateCost).toHaveLength(7);
});

it('adds an explicit reference plan and expected outcome for AI diagnosis', () => {
  const input = {
    ...camperGavi,
    attackerRoster: camperGavi.attackerRoster.slice(0, 3),
    defenderRoster: camperGavi.defenderRoster.slice(0, 2),
    beamWidth: 3,
    safety: 'any' as const,
  };
  const result = buildFullAutoPlanAtSafety(input, 100, new Map(), new Map());
  const actions = [
    { id: 'reference-1', actor: 'attacker', type: 'state' },
  ] as never[];
  const diagnostic = JSON.parse(
    formatPlanDiagnostic({
      fightName: 'Camper Gavi',
      input,
      attacker: input.attackerRoster[0].combatant,
      defender: input.defenderRoster[0].combatant,
      actions,
      results: [],
      attempt: { fightName: 'Camper Gavi', input, status: 'completed', result },
      includeDetails: false,
      expectedOutcome: 'specific-line',
      referencePlanNotes: 'Protect until the switch is available.',
    }),
  ) as {
    analysisRequest: {
      purpose: string;
      expectedOutcome: string;
      referencePlan: {
        source: string;
        actionCount: number;
        notes: string;
      };
      comparison: {
        referenceLineIsAvailable: boolean;
        autoPlanOutcome: string;
      };
    };
  };

  expect(diagnostic.analysisRequest).toMatchObject({
    purpose: 'diagnose-auto-planner-shortfall',
    expectedOutcome: 'specific-line',
    referencePlan: {
      source: 'current-edited-line',
      actionCount: 1,
      notes: 'Protect until the switch is available.',
    },
    comparison: {
      referenceLineIsAvailable: true,
      autoPlanOutcome: result.outcome,
    },
  });
});
