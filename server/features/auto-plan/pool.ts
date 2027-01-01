import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import type { FullAutoPlanInput, AutoPlanResult } from 'engine/autoPlan';
import type {
  FullBattleLoadoutTrial,
  OrderedFullBattleTrialRunner,
} from 'engine/autoPlan/autoPlanLoadout';
import type {
  BattleCost,
  ItemLoadoutChoices,
} from 'engine/autoPlan/autoPlanCandidates';
import {
  fullPlanItemChoices,
  fullPlanSearchCosts,
} from 'engine/autoPlan/autoPlanResultMetadata';

interface WorkerResult {
  runId: string;
  plan?: AutoPlanResult;
  searchCost?: BattleCost;
  itemChoices?: readonly [string, readonly (string | undefined)[]][];
  error?: string;
}

export function createServerAutoPlanTrialPool(runId: string): {
  runTrials: OrderedFullBattleTrialRunner;
} {
  const runInWorker = (
    trial: FullBattleLoadoutTrial,
    input: FullAutoPlanInput,
    searchNodeBudget: number,
    choices: ItemLoadoutChoices,
  ): Promise<AutoPlanResult> =>
    new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./worker.ts', import.meta.url));
      worker.once('message', (message: WorkerResult) => {
        if (message.runId !== runId) return;
        worker.terminate();
        if (message.error) {
          reject(new Error(message.error));
          return;
        }
        if (!message.plan) {
          reject(new Error(`Item trial ${trial.sequence} returned no plan.`));
          return;
        }
        if (message.searchCost) fullPlanSearchCosts.set(message.plan, message.searchCost);
        if (message.itemChoices) {
          fullPlanItemChoices.set(message.plan, new Map(message.itemChoices));
        }
        resolve(message.plan);
      });
      worker.once('error', (error) => {
        worker.terminate();
        reject(error);
      });
      worker.postMessage({
        runId,
        namespace: `${runId}-trial-${randomUUID()}`,
        input,
        searchNodeBudget,
        assignment: [...trial.assignment],
        choices: [...choices].map(([id, items]) => [id, [...items]]),
      });
    });

  const runTrials: OrderedFullBattleTrialRunner = async (
    trials,
    input,
    searchNodeBudget,
    choices,
    _estimatedTrialDurationMs,
    evaluateTrial,
    onStarted,
    onOrderedResult,
    onFallback,
  ) => {
    const workerCount = Math.min(2, trials.length);
    if (workerCount < 2) {
      onFallback?.('Only one item trial remained.');
      for (const trial of trials) {
        onStarted(trial);
        onOrderedResult(trial, evaluateTrial(trial));
      }
      return undefined;
    }

    for (let offset = 0; offset < trials.length; offset += workerCount) {
      const batch = trials.slice(offset, offset + workerCount);
      const work = batch.map((trial) => {
        onStarted(trial);
        return runInWorker(trial, input, searchNodeBudget, choices);
      });
      const results = await Promise.all(work);
      results.forEach((plan, index) => onOrderedResult(batch[index]!, plan));
    }
    return undefined;
  };

  return { runTrials };
}
