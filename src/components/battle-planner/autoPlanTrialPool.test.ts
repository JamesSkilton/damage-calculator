import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AutoPlanResult, FullAutoPlanInput } from 'adapters/autoPlan';
import type { FullBattleLoadoutTrial } from 'adapters/autoPlan/autoPlanLoadout';
import { fullPlanSearchNodes } from 'adapters/autoPlan/autoPlanResultMetadata';
import { createAutoPlanTrialPool } from './autoPlanTrialPool';
import type {
  AutoPlanTrialWorkerMessage,
  AutoPlanTrialWorkerRequest,
} from './autoPlanTrialWorkerMessages';

const emptyPlan: AutoPlanResult = {
  actions: [],
  attackerItem: undefined,
  outcome: 'guaranteed-ko',
  turns: 1,
  notes: [],
  itemChanges: {},
};

class MockTrialWorker {
  static workers: MockTrialWorker[] = [];
  static dispatched: number[] = [];
  static active = 0;
  static maximumActive = 0;
  static thirdDispatchedBeforeFirstFinished = false;
  static slowSequence = 1;
  static probeSequence = 2;
  static probeTarget = 3;
  static staleMessages = true;
  static failSequence?: number;

  onmessage:
    ((event: MessageEvent<AutoPlanTrialWorkerMessage>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  terminated = false;

  constructor() {
    MockTrialWorker.workers.push(this);
  }

  postMessage(request: AutoPlanTrialWorkerRequest) {
    if (request.type === 'init') {
      queueMicrotask(() =>
        this.onmessage?.({
          data: { type: 'ready', runId: request.runId },
        } as MessageEvent<AutoPlanTrialWorkerMessage>),
      );
      return;
    }
    MockTrialWorker.dispatched.push(request.sequence);
    MockTrialWorker.active++;
    MockTrialWorker.maximumActive = Math.max(
      MockTrialWorker.maximumActive,
      MockTrialWorker.active,
    );
    setTimeout(
      () => {
        MockTrialWorker.active--;
        if (request.sequence === MockTrialWorker.probeSequence)
          MockTrialWorker.thirdDispatchedBeforeFirstFinished =
            MockTrialWorker.dispatched.includes(MockTrialWorker.probeTarget);
        if (this.terminated) return;
        if (MockTrialWorker.staleMessages)
          this.onmessage?.({
            data: {
              type: 'result',
              runId: 'stale-run',
              sequence: request.sequence,
              plan: emptyPlan,
              searchCost: [0, 0, 0, 0, 0, 0, 0],
              searchNodes: request.sequence,
              itemChoices: [],
            },
          } as unknown as MessageEvent<AutoPlanTrialWorkerMessage>);
        if (MockTrialWorker.failSequence === request.sequence) {
          this.onmessage?.({
            data: {
              type: 'error',
              runId: request.runId,
              sequence: request.sequence,
              message: 'synthetic worker failure',
            },
          } as unknown as MessageEvent<AutoPlanTrialWorkerMessage>);
          return;
        }
        this.onmessage?.({
          data: {
            type: 'result',
            runId: request.runId,
            sequence: request.sequence,
            plan: emptyPlan,
            searchCost: [0, 0, 0, 0, 0, 0, 0],
            searchNodes: request.sequence,
            itemChoices: [],
          },
        } as unknown as MessageEvent<AutoPlanTrialWorkerMessage>);
      },
      request.sequence === MockTrialWorker.slowSequence ? 30 : 1,
    );
  }

  terminate() {
    this.terminated = true;
  }

  static reset() {
    MockTrialWorker.workers = [];
    MockTrialWorker.dispatched = [];
    MockTrialWorker.active = 0;
    MockTrialWorker.maximumActive = 0;
    MockTrialWorker.thirdDispatchedBeforeFirstFinished = false;
    MockTrialWorker.slowSequence = 1;
    MockTrialWorker.probeSequence = 2;
    MockTrialWorker.probeTarget = 3;
    MockTrialWorker.staleMessages = true;
    MockTrialWorker.failSequence = undefined;
  }
}

function createBatch(firstSequence = 1, count = 4) {
  const trials: FullBattleLoadoutTrial[] = Array.from(
    { length: count },
    (_, index) => firstSequence + index,
  ).map((sequence) => ({
    type: 'trial',
    sequence,
    assignment: new Map(),
    option: `trial ${sequence}`,
  }));
  const evaluateTrial = vi.fn(() => emptyPlan);
  const onStarted = vi.fn();
  const committed: number[] = [];
  const onOrderedResult = vi.fn((trial) => committed.push(trial.sequence));
  const input = {} as FullAutoPlanInput;
  return {
    trials,
    evaluateTrial,
    onStarted,
    committed,
    onOrderedResult,
    input,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  MockTrialWorker.reset();
});

describe('auto-plan item-trial worker pool', () => {
  it('bounds concurrent work and commits reverse-completing results in order', async () => {
    vi.stubGlobal('Worker', MockTrialWorker);
    vi.stubGlobal('navigator', { hardwareConcurrency: 8 });
    const batch = createBatch();
    const pool = createAutoPlanTrialPool('run-1');
    const fallback = await pool.runTrials(
      batch.trials,
      batch.input,
      20,
      new Map(),
      1000,
      batch.evaluateTrial,
      batch.onStarted,
      batch.onOrderedResult,
    );
    pool.dispose();

    expect(fallback).toBeUndefined();
    expect(MockTrialWorker.maximumActive).toBe(2);
    expect(MockTrialWorker.thirdDispatchedBeforeFirstFinished).toBe(false);
    expect(batch.committed).toEqual([1, 2, 3, 4]);
    expect(batch.onOrderedResult).toHaveBeenCalledTimes(4);
    expect(fullPlanSearchNodes.get(emptyPlan)).toBe(4);
    expect(batch.evaluateTrial).not.toHaveBeenCalled();
    expect(MockTrialWorker.workers).toHaveLength(2);
    expect(MockTrialWorker.workers.every((worker) => worker.terminated)).toBe(
      true,
    );
  });

  it('uses serial evaluation when worker capacity is unavailable', async () => {
    vi.stubGlobal('Worker', MockTrialWorker);
    vi.stubGlobal('navigator', { hardwareConcurrency: 1 });
    const batch = createBatch();
    const pool = createAutoPlanTrialPool('run-2');
    const fallback = await pool.runTrials(
      batch.trials,
      batch.input,
      20,
      new Map(),
      1000,
      batch.evaluateTrial,
      batch.onStarted,
      batch.onOrderedResult,
    );
    pool.dispose();

    expect(fallback).toContain('Insufficient logical processors');
    expect(batch.evaluateTrial).toHaveBeenCalledTimes(batch.trials.length);
    expect(batch.committed).toEqual([1, 2, 3, 4]);
    expect(MockTrialWorker.workers).toHaveLength(0);
  });

  it('avoids worker startup when estimated savings cannot amortize it', async () => {
    vi.stubGlobal('Worker', MockTrialWorker);
    vi.stubGlobal('navigator', { hardwareConcurrency: 4 });
    const batch = createBatch();
    const pool = createAutoPlanTrialPool('run-small-batch');
    const fallbackEvents: string[] = [];
    const fallback = await pool.runTrials(
      batch.trials,
      batch.input,
      20,
      new Map(),
      1,
      batch.evaluateTrial,
      batch.onStarted,
      batch.onOrderedResult,
      (reason) => fallbackEvents.push(reason),
    );
    pool.dispose();

    expect(fallback).toContain('below worker startup overhead');
    expect(fallbackEvents).toEqual([fallback]);
    expect(batch.evaluateTrial).toHaveBeenCalledTimes(batch.trials.length);
    expect(MockTrialWorker.workers).toHaveLength(0);
  });

  it('announces startup fallback before serial item work begins', async () => {
    class FailingWorker {
      constructor() {
        throw new Error('synthetic startup failure');
      }
    }
    vi.stubGlobal('Worker', FailingWorker);
    vi.stubGlobal('navigator', { hardwareConcurrency: 4 });
    const batch = createBatch();
    const events: string[] = [];
    const pool = createAutoPlanTrialPool('run-startup');
    const fallback = await pool.runTrials(
      batch.trials,
      batch.input,
      20,
      new Map(),
      1000,
      (trial) => {
        events.push(`evaluate ${trial.sequence}`);
        return emptyPlan;
      },
      (trial) => events.push(`start ${trial.sequence}`),
      (trial) => events.push(`commit ${trial.sequence}`),
      () => events.push('serial fallback'),
    );
    pool.dispose();

    expect(fallback).toContain('synthetic startup failure');
    expect(events[0]).toBe('serial fallback');
    expect(events[1]).toBe('start 1');
    expect(events[2]).toBe('evaluate 1');
    expect(events.at(-1)).toBe('commit 4');
  });

  it('supports a single-worker pool for serial-baseline comparisons', async () => {
    vi.stubGlobal('Worker', MockTrialWorker);
    vi.stubGlobal('navigator', { hardwareConcurrency: 2 });
    const batch = createBatch();
    const pool = createAutoPlanTrialPool('run-1-worker', 1);
    await pool.runTrials(
      batch.trials,
      batch.input,
      20,
      new Map(),
      1000,
      batch.evaluateTrial,
      batch.onStarted,
      batch.onOrderedResult,
    );
    pool.dispose();

    expect(MockTrialWorker.maximumActive).toBe(1);
    expect(MockTrialWorker.workers).toHaveLength(1);
    expect(batch.committed).toEqual([1, 2, 3, 4]);
  });

  it('orders a dispatched suffix whose first trial was evaluated serially', async () => {
    vi.stubGlobal('Worker', MockTrialWorker);
    vi.stubGlobal('navigator', { hardwareConcurrency: 4 });
    MockTrialWorker.slowSequence = 2;
    MockTrialWorker.probeSequence = 3;
    MockTrialWorker.probeTarget = 4;
    const batch = createBatch(2, 3);
    const pool = createAutoPlanTrialPool('run-after-first-serial-trial');
    await pool.runTrials(
      batch.trials,
      batch.input,
      20,
      new Map(),
      1000,
      batch.evaluateTrial,
      batch.onStarted,
      batch.onOrderedResult,
    );
    pool.dispose();

    expect(MockTrialWorker.thirdDispatchedBeforeFirstFinished).toBe(false);
    expect(batch.committed).toEqual([2, 3, 4]);
  });

  it('surfaces trial execution failures', async () => {
    vi.stubGlobal('Worker', MockTrialWorker);
    vi.stubGlobal('navigator', { hardwareConcurrency: 4 });
    MockTrialWorker.failSequence = 1;
    const batch = createBatch();
    const pool = createAutoPlanTrialPool('run-3');

    await expect(
      pool.runTrials(
        batch.trials,
        batch.input,
        20,
        new Map(),
        1000,
        batch.evaluateTrial,
        batch.onStarted,
        batch.onOrderedResult,
      ),
    ).rejects.toThrow('Item trial 1 failed: synthetic worker failure');
    pool.dispose();
    expect(MockTrialWorker.workers.every((worker) => worker.terminated)).toBe(
      true,
    );
  });

  it('discards active trial messages when the pool is cancelled', async () => {
    vi.stubGlobal('Worker', MockTrialWorker);
    vi.stubGlobal('navigator', { hardwareConcurrency: 4 });
    const batch = createBatch();
    const pool = createAutoPlanTrialPool('run-4');
    const pending = pool.runTrials(
      batch.trials,
      batch.input,
      20,
      new Map(),
      1000,
      batch.evaluateTrial,
      batch.onStarted,
      batch.onOrderedResult,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(batch.onStarted).toHaveBeenCalled();
    pool.dispose();

    await expect(pending).rejects.toThrow('worker pool was cancelled');
    expect(batch.onOrderedResult).not.toHaveBeenCalled();
    expect(MockTrialWorker.workers.every((worker) => worker.terminated)).toBe(
      true,
    );
  });
});
