import { cpus } from 'node:os';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { buildFullAutoPlan } from '../src/adapters/autoPlan/autoPlanWholeBattle';
import { buildFullAutoPlanAtSafety } from '../src/adapters/autoPlan/autoPlanBattleSearch';
import type { FullAutoPlanInput } from '../src/adapters/autoPlan/autoPlan.types';
import { camperGavi } from '../src/adapters/fixtures/camperGavi';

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
const diagnosticPath = process.argv[3];
const mode = process.argv[4] ?? 'full';
if (mode !== 'full' && mode !== 'first') {
  throw new Error('Benchmark mode must be "full" or "first".');
}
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
          input,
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
