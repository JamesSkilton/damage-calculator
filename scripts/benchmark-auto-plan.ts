import { cpus } from 'node:os';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { buildFullAutoPlan } from '../src/adapters/autoPlan/autoPlanWholeBattle';
import { buildFullAutoPlanAtSafety } from '../src/adapters/autoPlan/autoPlanBattleSearch';
import { fullPlanSearchNodes } from '../src/adapters/autoPlan/autoPlanResultMetadata';
import type { FullAutoPlanInput } from '../src/adapters/autoPlan/autoPlan.types';
import { camperGavi } from '../src/adapters/fixtures/camperGavi';
import { createBattleFieldDraft } from '../src/components/combatant/shared/battleFieldDraft';

const runs = Number(process.argv[2] ?? 3);
if (!Number.isInteger(runs) || runs < 1) {
  throw new Error('Provide a positive number of benchmark runs.');
}

const reducedInput = {
  ...camperGavi,
  attackerRoster: camperGavi.attackerRoster.slice(0, 3),
  defenderRoster: camperGavi.defenderRoster.slice(0, 2),
  availableItems: camperGavi.availableItems.filter(({ name }) =>
    ['Silk Scarf', 'Oran Berry'].includes(name),
  ),
  beamWidth: 1,
  safety: 'no-death' as const,
};
const modeNames = new Set(['full', 'first', 'shadow']);
const fixtureArg = process.argv[3];
const explicitMode = process.argv[4];
const modeName =
  explicitMode ??
  (fixtureArg && modeNames.has(fixtureArg) ? fixtureArg : 'full');
const diagnosticPath =
  fixtureArg && modeNames.has(fixtureArg) && !explicitMode
    ? undefined
    : fixtureArg;
if (!modeNames.has(modeName)) {
  throw new Error('Benchmark mode must be "full", "first", or "shadow".');
}
const mode = modeName as 'full' | 'first' | 'shadow';
let input: FullAutoPlanInput = reducedInput;
if (diagnosticPath === 'item-order') {
  const attacker = camperGavi.attackerRoster[0];
  const defender = camperGavi.defenderRoster[0];
  const tackle = { ...attacker.moves[0], name: 'Tackle' };
  input = {
    ...camperGavi,
    attackerRoster: [
      ...Array.from({ length: 8 }, (_, index) => ({
        ...attacker,
        id: `weak-${index}`,
        label: `Weak ${index}`,
        combatant: { ...attacker.combatant, level: 10, item: undefined },
        moves: [tackle],
      })),
      {
        ...attacker,
        id: 'strong',
        label: 'Strong',
        combatant: { ...attacker.combatant, level: 30, item: undefined },
        moves: [tackle],
      },
    ],
    defenderRoster: [
      { ...defender, combatant: { ...defender.combatant, currentHp: 25 } },
    ],
    attackerRosterId: 'weak-0',
    defenderRosterId: defender.id,
    beamWidth: 1,
    safety: 'any',
    availableItems: [{ name: 'Silk Scarf', quantity: 1 }],
  };
} else if (diagnosticPath === 'shadow-noop') {
  const attacker = camperGavi.attackerRoster[0]!;
  const defender = camperGavi.defenderRoster[0]!;
  input = {
    ...camperGavi,
    field: createBattleFieldDraft(9),
    attackerRoster: [
      {
        ...attacker,
        combatant: {
          ...attacker.combatant,
          ability: undefined,
          item: undefined,
          isTerastallized: false,
          teratype: undefined,
        },
        moves: [{ ...attacker.moves[0]!, name: 'Thunderbolt' }],
      },
    ],
    defenderRoster: [
      {
        ...defender,
        combatant: {
          ...defender.combatant,
          ability: undefined,
          item: undefined,
          isTerastallized: false,
          teratype: undefined,
        },
        moves: [{ ...defender.moves[0]!, name: 'Tackle' }],
      },
    ],
    attackerRosterId: attacker.id,
    defenderRosterId: defender.id,
    useRunAndBunAi: false,
    beamWidth: 1,
    safety: 'any',
    availableItems: [{ name: 'Silk Scarf', quantity: 1 }],
  };
} else if (diagnosticPath) {
  const diagnostic = JSON.parse(readFileSync(diagnosticPath, 'utf8')) as {
    format?: string;
    lastAutoPlan?: { input?: FullAutoPlanInput };
  };
  if (
    diagnostic.format !== 'battle-plan-diagnostic-v1' ||
    !diagnostic.lastAutoPlan?.input
  ) {
    throw new Error('The diagnostic must contain a previous auto-plan input.');
  }
  input = diagnostic.lastAutoPlan.input;
}

console.log(
  JSON.stringify({
    fixture:
      diagnosticPath === 'item-order'
        ? 'synthetic item ordering: 9 attackers, 1 opponent, width 1'
        : diagnosticPath === 'shadow-noop'
          ? 'synthetic unused-type booster: 1 attacker, 1 opponent, width 1'
          : diagnosticPath
            ? 'supplied diagnostic'
            : 'Camper Gavi reduced: 3 attackers, 2 opponents, width 1',
    node: process.version,
    cpu: cpus()[0]?.model,
    mode,
    runs,
  }),
);
for (let run = 1; run <= runs; run++) {
  const started = performance.now();
  let checks = 0;
  let firstCandidateMilliseconds: number | undefined;
  let lastCandidateMilliseconds: number | undefined;
  let candidateCount = 0;
  const plan =
    mode === 'first'
      ? buildFullAutoPlanAtSafety(
          { ...input, beamWidth: 1 },
          750,
          new Map(),
          new Map(),
        )
      : buildFullAutoPlan(
          mode === 'shadow'
            ? { ...input, shadowLoadoutScreening: true }
            : input,
          (progress) => {
            checks = progress.completed;
          },
          () => {
            const elapsed = Math.round(performance.now() - started);
            firstCandidateMilliseconds ??= elapsed;
            lastCandidateMilliseconds = elapsed;
            candidateCount++;
          },
        );
  const milliseconds = Math.round(performance.now() - started);
  const screeningEntries = plan.decisionTrace?.filter(
    (entry) => entry.decision === 'whole-battle item screening',
  );
  const semanticHash = createHash('sha256')
    .update(
      JSON.stringify(plan, (key, value) => (key === 'id' ? undefined : value)),
    )
    .digest('hex');
  console.log(
    JSON.stringify({
      run,
      milliseconds,
      firstCandidateMilliseconds,
      lastCandidateMilliseconds,
      candidateCount: mode === 'first' ? undefined : candidateCount,
      checks: mode === 'first' ? 1 : checks,
      fullSearches: mode === 'first' ? 1 : checks,
      searchNodes: fullPlanSearchNodes.get(plan),
      screeningProposals: screeningEntries?.length ?? 0,
      screeningObjectiveChanges:
        screeningEntries?.filter((entry) =>
          entry.reason.includes('objective changed'),
        ).length ?? 0,
      screeningBehaviorChanges:
        screeningEntries?.filter((entry) =>
          entry.reason.includes('battle behavior changed'),
        ).length ?? 0,
      screeningAllocationChanges:
        screeningEntries?.filter((entry) =>
          entry.reason.includes('item allocation changed'),
        ).length ?? 0,
      screeningComparisons: screeningEntries?.map(({ option, reason }) => ({
        option,
        reason,
      })),
      fullSearchesAvoided: 0,
      outcome: plan.outcome,
      safetyTierAchieved: plan.safetyTierAchieved,
      turns: plan.turns,
      remainingOpponents: plan.remainingOpponentIds,
      itemChanges: plan.itemChanges,
      budgetNotes: plan.notes.filter((note) => note.includes('budget')),
      traceCount: plan.decisionTrace?.length,
      semanticHash,
      rssBytes: process.memoryUsage().rss,
    }),
  );
}
