/** Runs the planner on every saved missed line and compares it with the baseline. */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { importPlanDiagnostic } from '../src/components/battle-planner/importPlanDiagnostic';
import {
  compareCase,
  evaluateCase,
  type CaseResult,
} from '../server/engine/autoPlan/autoPlanCases';

const directory = 'missed-lines';
const baselinePath = join(directory, 'baseline.json');
const args = process.argv.slice(2).map((arg) => arg.replace(/^--/, ''));
const update = args.includes('update');
const filter = args.find((arg) => arg !== 'update');

const names = readdirSync(directory)
  .filter((name) => name.endsWith('.json') && name !== 'baseline.json')
  .filter((name) => !filter || name.includes(filter));
if (!names.length)
  console.log(`No cases found. Copy a plan diagnostic into ${directory}\\.`);

const baseline: Record<string, CaseResult> = existsSync(baselinePath)
  ? JSON.parse(readFileSync(baselinePath, 'utf8'))
  : {};
const changeLabels = {
  new: 'not in baseline',
  gained: 'NEWLY FOUND',
  lost: 'LOST',
  same: 'unchanged',
};
let failed = false;

for (const name of names) {
  const started = Date.now();
  try {
    console.log(`\n${name}: starting`);
    const { input, actions } = importPlanDiagnostic(
      readFileSync(join(directory, name), 'utf8'),
      'current',
    );
    if (!actions.length) throw new Error('No entered line in this diagnostic.');
    let previous = '';
    let lastPrinted = 0;
    let lastCompleted = -1;
    const result = evaluateCase(
      input,
      actions,
      ({ message, completed, total }) => {
        const progress = `${completed}/${total} ${message}`;
        if (
          progress !== previous &&
          (completed !== lastCompleted || Date.now() - lastPrinted >= 30000)
        ) {
          console.log(`  ${progress}`);
          previous = progress;
          lastPrinted = Date.now();
          lastCompleted = completed;
        }
      },
    );
    const change = compareCase(result, baseline[name]);
    if (change === 'lost') process.exitCode = 1;
    console.log(
      `${name}: ${result.found ? (result.matched ? 'found, your line' : 'found, a different line') : 'missed'} (${changeLabels[change]}, ${Math.round((Date.now() - started) / 1000)}s)`,
    );
    baseline[name] = result;
  } catch (error) {
    failed = true;
    process.exitCode = 1;
    console.log(
      `${name}: could not run: ${error instanceof Error ? error.message : error}`,
    );
  }
}

if (update && names.length && !failed) {
  writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
  console.log(`Baseline saved to ${baselinePath}.`);
} else if (update && failed) {
  console.log('Baseline not saved because a case failed to run.');
}
