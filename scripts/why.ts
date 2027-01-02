/** Explains where the planner would part ways with the line saved in a plan summary. */
import { readFileSync } from 'node:fs';
import { importPlanDiagnostic } from '../src/components/battle-planner/importPlanDiagnostic';
import {
  replayReferenceLine,
  type ReplayResponse,
} from '../server/engine/autoPlan/autoPlanReplay';
import type {
  AutoPlanSafety,
  FullAutoPlanInput,
} from '../server/engine/autoPlan/autoPlan.types';
import { buildFullAutoPlanAtSafety } from '../server/engine/autoPlan/autoPlanBattleSearch';
import { checkLineDecisions } from '../server/engine/autoPlan/autoPlanCheckpoints';
import {
  createLineFollower,
  followLine,
} from '../server/engine/autoPlan/autoPlanFollow';
import { resolveFullPlanSearchBudget } from '../server/engine/autoPlan/autoPlanSettings';

const args = process.argv.slice(2);
// Dashes are optional because `npm run` in PowerShell swallows `--flags`.
const options = args.map((arg) => arg.replace(/^--/, ''));
const isOption = (option: string) =>
  option === 'follow' ||
  option === 'steps' ||
  /^(safety|opponent|width|nodes)=/.test(option);
const flag = (name: string) =>
  options
    .find((option) => option.startsWith(`${name}=`))
    ?.slice(name.length + 1);
const path = options.find((option) => !isOption(option));
const safety = flag('safety') as AutoPlanSafety | undefined;
const opponent = flag('opponent');
const number = (name: string) => {
  const value = flag(name);
  if (value === undefined) return undefined;
  if (!(Number(value) > 0)) throw new Error(`${name} needs a number above 0.`);
  return Number(value);
};
if (
  !path ||
  (safety && !['any', 'no-death', 'crit-safe'].includes(safety)) ||
  (opponent && opponent !== 'most-likely' && !(Number(opponent) > 0))
) {
  throw new Error(
    'Usage: npm run why -- <plan-summary.json> [follow] [steps] [safety=any|no-death|crit-safe] [opponent=most-likely|<minimum percent>] [width=<1-10>] [nodes=<count>]',
  );
}

const imported = importPlanDiagnostic(readFileSync(path, 'utf8'), 'current');
const input: FullAutoPlanInput = {
  ...imported.input,
  safety: safety ?? imported.input.safety,
  ...(opponent && {
    opponentMoves:
      opponent === 'most-likely'
        ? { mode: 'most-likely' }
        : { mode: 'threshold', minimumPercent: Number(opponent) },
  }),
};
if (imported.actions.length === 0)
  throw new Error('This summary has no entered line to replay.');
const report = replayReferenceLine(input, imported.actions);

const breaks = (response: ReplayResponse) =>
  response.considered && response.failure;
const chanceLabel = ({ chance }: ReplayResponse) =>
  chance === undefined
    ? ''
    : ` (AI ${chance > 0 && chance < 0.01 ? '<1' : Math.round(chance * 100)}%)`;
const describe = (response: ReplayResponse) => {
  const hp = response.hp ? ` HP ${response.hp.min}-${response.hp.max}.` : '';
  const verdict = response.failure
    ? `${response.considered ? 'FAILS' : 'fails'}: ${response.failure}`
    : `ok.${hp}`;
  const tags = [
    response.inLine ? 'in your line' : '',
    response.considered ? '' : 'not required by the planner',
  ].filter(Boolean);
  return `    ${response.move}${chanceLabel(response)} ${verdict}${tags.length ? ` [${tags.join(', ')}]` : ''}`;
};

console.log(
  `${imported.fightName ?? path} | safety ${input.safety ?? 'any'} | lead ${report.lead}`,
);
console.log(`Party (${report.party.length}): ${report.party.join(', ')}`);
const failing = report.turns.filter((turn) => turn.responses.some(breaks));
console.log(
  failing.length
    ? `\nThe planner would reject this line:\n${failing
        .map(
          (turn) =>
            `  turn ${turn.turn}, ${turn.action}: ${turn.responses
              .filter(breaks)
              .map((response) => `${response.move}${chanceLabel(response)}`)
              .join(', ')}`,
        )
        .join('\n')}`
    : '\nEvery turn passes the tested responses. This does not show that the search would generate the line.',
);
console.log(
  report.remainingOpponents.length
    ? `Line does not finish: ${report.remainingOpponents.join(', ')} left.`
    : 'Line knocks out every opponent.',
);
for (const note of report.notes) console.log(note);
for (const turn of report.turns) {
  console.log(
    `\nTurn ${turn.turn}  ${turn.attacker} (${turn.hp > 0 ? `HP ${turn.hp}` : 'full HP'}) vs ${turn.defender}: ${turn.action}`,
  );
  for (const note of turn.notes) console.log(`    note: ${note}`);
  for (const response of turn.responses) console.log(describe(response));
}

if (options.includes('follow')) followSearch();
if (options.includes('steps')) checkSteps();

function searchSettings() {
  return {
    beamWidth: number('width') ?? input.beamWidth ?? 3,
    nodes:
      number('nodes') ?? resolveFullPlanSearchBudget(input.searchNodeBudget),
  };
}

/** Checks each decision from the line's own position. */
function checkSteps() {
  const { beamWidth, nodes } = searchSettings();
  console.log(
    `\n=== Each decision from your position: safety ${input.safety ?? 'any'}, width ${beamWidth}, ${nodes} nodes each, held items as saved ===`,
  );
  const checks = checkLineDecisions(
    { ...input, beamWidth },
    imported.actions,
    nodes,
    ({ step, description, kept, unspecified, notes }) => {
      console.log(
        `\nTurn ${step.turn}  ${description}: ${unspecified ? 'unspecified (not assessed)' : kept ? 'observed' : 'not observed'}`,
      );
      // A kept decision can still depend on the wider second-pass shortlist.
      for (const { message, count } of notes)
        if (!kept || message.includes('shortlist'))
          console.log(`    ${message}${count > 1 ? ` (x${count})` : ''}`);
    },
  );
  console.log(
    `\nObserved ${checks.filter(({ kept, unspecified }) => kept && !unspecified).length} of ${checks.filter(({ unspecified }) => !unspecified).length} specified decisions from their recorded positions. Not observed does not necessarily mean rejected: search limits may have prevented a decision.`,
  );
}

/** Runs one search pass and reports how far it got along the line. */
function followSearch() {
  const { beamWidth, nodes } = searchSettings();
  const label = (id: string) =>
    input.attackerRoster.find((entry) => entry.id === id)?.label ?? id;
  const follower = createLineFollower(
    imported.actions,
    input.attackerRosterId,
    label,
  );
  console.log(
    `\n=== Search: safety ${input.safety ?? 'any'}, width ${beamWidth}, ${nodes} nodes, held items as saved ===`,
  );
  const plan = followLine(follower, () =>
    buildFullAutoPlanAtSafety(
      { ...input, beamWidth },
      nodes,
      new Map(),
      new Map(),
    ),
  );
  const { steps } = follower;
  const { generated, kept, notes } = follower.report();
  console.log(
    plan.outcome === 'no-ko'
      ? `The search found no complete plan (${plan.remainingOpponentIds?.length ?? 'all'} opponent(s) left).`
      : `The search found a ${plan.outcome} plan: ${follower.describeActions(plan.actions)}`,
  );
  if (kept >= steps.length) {
    console.log('The search kept your whole line.');
    return;
  }
  console.log(
    `Your line was kept for ${kept} of ${steps.length} decisions and reached for ${Math.max(kept, generated)}.`,
  );
  steps.forEach((step, index) => {
    const status =
      index < kept
        ? 'kept'
        : index < generated
          ? 'reached, not kept'
          : 'never reached';
    const messages = [...(notes.get(index) ?? [])];
    // Later turns only matter if the search got far enough to say something about them.
    if (index > Math.max(kept, generated) && !messages.length) return;
    console.log(`\nTurn ${step.turn}  ${follower.describe(step)}: ${status}`);
    if (index >= kept)
      for (const [message, count] of messages)
        console.log(`    ${message}${count > 1 ? ` (x${count})` : ''}`);
  });
}
