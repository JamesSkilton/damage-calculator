import {
  fullPlanItemChoices,
  fullPlanSearchNodes,
  fullPlanSearchCosts,
} from 'adapters/autoPlan/autoPlanResultMetadata';
import type { FullAutoPlanInput } from 'adapters/autoPlan';
import type {
  FullBattleLoadoutTrial,
  OrderedFullBattleTrialRunner,
} from 'adapters/autoPlan/autoPlanLoadout';
import type { AutoPlanResult } from 'adapters/autoPlan';
import type { ItemLoadoutChoices } from 'adapters/autoPlan/autoPlanCandidates';
import {
  serializeItemLoadoutChoices,
  type AutoPlanTrialWorkerMessage,
  type AutoPlanTrialWorkerRequest,
} from './autoPlanTrialWorkerMessages';

const MIN_ESTIMATED_PARALLEL_SAVINGS_MS = 1_500;

function workerCountFor(
  concurrency: number,
  requestedPoolSize: number,
): number {
  return Math.min(
    2,
    Math.floor(requestedPoolSize),
    Math.max(0, Math.floor(concurrency) - 1),
  );
}

interface TrialWorkerSlot {
  worker: Worker;
  ready: boolean;
  sequence?: number;
  resolveReady: () => void;
  rejectReady: (error: Error) => void;
}

interface ActiveTrialBatch {
  trials: readonly FullBattleLoadoutTrial[];
  input: FullAutoPlanInput;
  searchNodeBudget: number;
  choices: ItemLoadoutChoices;
  onStarted: (trial: FullBattleLoadoutTrial) => void;
  onOrderedResult: (
    trial: FullBattleLoadoutTrial,
    result: AutoPlanResult,
  ) => void;
  nextDispatch: number;
  nextCommit: number;
  results: Map<number, AutoPlanResult>;
  resolve: (fallback: string | undefined) => void;
  reject: (error: Error) => void;
}

export function createAutoPlanTrialPool(
  runId: string,
  requestedPoolSize = 2,
): {
  runTrials: OrderedFullBattleTrialRunner;
  dispose: () => void;
} {
  let slots: TrialWorkerSlot[] = [];
  let startup: Promise<string | undefined> | undefined;
  let activeBatch: ActiveTrialBatch | undefined;
  let jobCounter = 0;
  let disposed = false;
  let startupReject: ((error: Error) => void) | undefined;
  let poolStarted = false;

  const terminate = () => {
    for (const slot of slots) slot.worker.terminate();
    slots = [];
  };
  const failBatch = (error: Error) => {
    const batch = activeBatch;
    activeBatch = undefined;
    terminate();
    batch?.reject(error);
  };
  const serialFallback = (
    reason: string,
    trials: readonly FullBattleLoadoutTrial[],
    evaluateTrial: (trial: FullBattleLoadoutTrial) => AutoPlanResult,
    onStarted: (trial: FullBattleLoadoutTrial) => void,
    onOrderedResult: (
      trial: FullBattleLoadoutTrial,
      result: AutoPlanResult,
    ) => void,
    onFallback?: (reason: string) => void,
  ) => {
    onFallback?.(reason);
    for (const trial of trials) {
      onStarted(trial);
      onOrderedResult(trial, evaluateTrial(trial));
    }
    return reason;
  };
  const handleMessage = (
    slot: TrialWorkerSlot,
    message: AutoPlanTrialWorkerMessage,
  ) => {
    if (message.runId !== runId) return;
    if (message.type === 'ready') {
      if (!slot.ready) {
        slot.ready = true;
        slot.resolveReady();
      }
      return;
    }
    const batch = activeBatch;
    if (!batch) return;
    if (message.type === 'error') {
      if (message.sequence !== slot.sequence) return;
      failBatch(
        new Error(`Item trial ${message.sequence} failed: ${message.message}`),
      );
      return;
    }
    if (message.sequence !== slot.sequence) return;
    if (!message.searchCost) {
      failBatch(
        new Error(
          `Item trial ${message.sequence} omitted search-cost metadata.`,
        ),
      );
      return;
    }
    fullPlanSearchCosts.set(message.plan, message.searchCost);
    if (message.searchNodes !== undefined)
      fullPlanSearchNodes.set(message.plan, message.searchNodes);
    if (message.itemChoices)
      fullPlanItemChoices.set(message.plan, new Map(message.itemChoices));
    slot.sequence = undefined;
    batch.results.set(message.sequence, message.plan);
    while (batch.trials[batch.nextCommit]) {
      const trial = batch.trials[batch.nextCommit]!;
      const sequence = trial.sequence;
      if (!batch.results.has(sequence)) break;
      const result = batch.results.get(sequence)!;
      batch.results.delete(sequence);
      try {
        batch.onOrderedResult(trial, result);
      } catch (error) {
        failBatch(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      batch.nextCommit++;
    }
    if (batch.nextCommit === batch.trials.length) {
      activeBatch = undefined;
      batch.resolve(undefined);
      return;
    }
    dispatch(batch);
  };
  const dispatch = (batch: ActiveTrialBatch) => {
    try {
      for (const slot of slots) {
        if (
          slot.sequence !== undefined ||
          batch.nextDispatch >= batch.trials.length ||
          batch.nextDispatch >= batch.nextCommit + slots.length
        )
          continue;
        const trial = batch.trials[batch.nextDispatch++];
        slot.sequence = trial.sequence;
        batch.onStarted(trial);
        const request: AutoPlanTrialWorkerRequest = {
          type: 'trial',
          runId,
          sequence: trial.sequence,
          namespace: `${runId}-trial-${++jobCounter}`,
          input: batch.input,
          searchNodeBudget: batch.searchNodeBudget,
          assignment: [...trial.assignment],
          choices: serializeItemLoadoutChoices(batch.choices),
        };
        slot.worker.postMessage(request);
      }
    } catch (error) {
      failBatch(error instanceof Error ? error : new Error(String(error)));
    }
  };
  const start = async (): Promise<string | undefined> => {
    if (typeof Worker === 'undefined')
      return 'Web Workers are unavailable in this environment.';
    const concurrency = globalThis.navigator?.hardwareConcurrency;
    if (!Number.isFinite(concurrency) || concurrency! < 1)
      return 'Hardware concurrency is unavailable in this environment.';
    if (typeof structuredClone !== 'function')
      return 'Structured cloning is unavailable in this environment.';
    if (requestedPoolSize < 1)
      return 'The requested item-trial worker pool is empty.';
    const workerCount = workerCountFor(concurrency!, requestedPoolSize);
    if (workerCount < 1 || (requestedPoolSize > 1 && workerCount < 2))
      return 'Insufficient logical processors for independent trial workers.';
    return startWorkers(workerCount);
  };
  const startWorkers = async (
    workerCount: number,
  ): Promise<string | undefined> => {
    try {
      const readyPromises: Promise<void>[] = [];
      for (let index = 0; index < workerCount; index++) {
        let resolveReady!: () => void;
        let rejectReady!: (error: Error) => void;
        const ready = new Promise<void>((resolve, reject) => {
          resolveReady = resolve;
          rejectReady = reject;
        });
        const worker = new Worker(
          new URL('./autoPlanTrialWorker.ts', import.meta.url),
          { type: 'module' },
        );
        const slot: TrialWorkerSlot = {
          worker,
          ready: false,
          resolveReady,
          rejectReady,
        };
        worker.onmessage = (event: MessageEvent<AutoPlanTrialWorkerMessage>) =>
          handleMessage(slot, event.data);
        worker.onerror = (event) => {
          const error = new Error(
            event.message || 'An item-trial worker could not start.',
          );
          if (!poolStarted) {
            slot.rejectReady(error);
            startupReject?.(error);
          } else failBatch(error);
        };
        worker.onmessageerror = () => {
          const error = new Error(
            'An item-trial worker sent an unreadable message.',
          );
          if (!poolStarted) {
            slot.rejectReady(error);
            startupReject?.(error);
          } else failBatch(error);
        };
        slots.push(slot);
        readyPromises.push(ready);
        worker.postMessage({
          type: 'init',
          runId,
        } satisfies AutoPlanTrialWorkerRequest);
      }
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const failedStartup = new Promise<never>((_, reject) => {
        startupReject = reject;
      });
      await Promise.race([
        Promise.all(readyPromises),
        failedStartup,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error('Item-trial workers did not become ready.')),
            15_000,
          );
        }),
      ]).finally(() => {
        if (timeout) clearTimeout(timeout);
        startupReject = undefined;
      });
      poolStarted = true;
      return undefined;
    } catch (error) {
      terminate();
      return error instanceof Error ? error.message : String(error);
    }
  };

  const runTrials: OrderedFullBattleTrialRunner = async (
    trials,
    input,
    searchNodeBudget,
    choices,
    estimatedTrialDurationMs,
    evaluateTrial,
    onStarted,
    onOrderedResult,
    onFallback,
  ) => {
    if (disposed)
      throw new Error('The item-trial worker pool has been disposed.');
    if (typeof Worker === 'undefined')
      return serialFallback(
        'Web Workers are unavailable in this environment.',
        trials,
        evaluateTrial,
        onStarted,
        onOrderedResult,
        onFallback,
      );
    const concurrency = globalThis.navigator?.hardwareConcurrency;
    if (!Number.isFinite(concurrency) || concurrency! < 1)
      return serialFallback(
        'Hardware concurrency is unavailable in this environment.',
        trials,
        evaluateTrial,
        onStarted,
        onOrderedResult,
        onFallback,
      );
    if (typeof structuredClone !== 'function')
      return serialFallback(
        'Structured cloning is unavailable in this environment.',
        trials,
        evaluateTrial,
        onStarted,
        onOrderedResult,
        onFallback,
      );
    if (!startup) {
      const workers = workerCountFor(concurrency!, requestedPoolSize);
      if (workers < 1 || (requestedPoolSize > 1 && workers < 2))
        return serialFallback(
          'Insufficient logical processors for independent trial workers.',
          trials,
          evaluateTrial,
          onStarted,
          onOrderedResult,
          onFallback,
        );
      if (requestedPoolSize > 1) {
        const estimatedSavings =
          (trials.length - Math.ceil(trials.length / workers)) *
          estimatedTrialDurationMs;
        if (estimatedSavings < MIN_ESTIMATED_PARALLEL_SAVINGS_MS)
          return serialFallback(
            `Estimated trial savings (${Math.round(estimatedSavings)} ms) are below worker startup overhead.`,
            trials,
            evaluateTrial,
            onStarted,
            onOrderedResult,
            onFallback,
          );
      }
    }
    startup ??= start();
    const startupError = await startup;
    if (startupError)
      return serialFallback(
        startupError,
        trials,
        evaluateTrial,
        onStarted,
        onOrderedResult,
        onFallback,
      );
    if (!slots.length)
      return serialFallback(
        'The item-trial worker pool is unavailable.',
        trials,
        evaluateTrial,
        onStarted,
        onOrderedResult,
        onFallback,
      );
    try {
      const firstTrial = trials[0];
      structuredClone({
        runId,
        sequence: firstTrial.sequence,
        namespace: `${runId}-trial-preflight`,
        input,
        searchNodeBudget,
        assignment: [...firstTrial.assignment],
        choices: serializeItemLoadoutChoices(choices),
      });
    } catch (error) {
      terminate();
      const reason = `A trial could not be cloned: ${error instanceof Error ? error.message : String(error)}`;
      startup = Promise.resolve(reason);
      return serialFallback(
        reason,
        trials,
        evaluateTrial,
        onStarted,
        onOrderedResult,
        onFallback,
      );
    }
    return new Promise<string | undefined>((resolve, reject) => {
      const batch: ActiveTrialBatch = {
        trials,
        input,
        searchNodeBudget,
        choices,
        onStarted,
        onOrderedResult,
        nextDispatch: 0,
        nextCommit: 0,
        results: new Map(),
        resolve,
        reject,
      };
      activeBatch = batch;
      dispatch(batch);
    });
  };
  const dispose = () => {
    disposed = true;
    if (activeBatch) {
      activeBatch.reject(
        new Error('The item-trial worker pool was cancelled.'),
      );
      activeBatch = undefined;
    }
    terminate();
  };
  return { runTrials, dispose };
}
