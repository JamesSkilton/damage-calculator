import type { AutoPlanResult, FullAutoPlanInput } from 'adapters/autoPlan';
import type {
  BattleCost,
  ItemLoadoutChoices,
} from 'adapters/autoPlan/autoPlanCandidates';

export type AutoPlanTrialWorkerRequest =
  | { type: 'init'; runId: string }
  | {
      type: 'trial';
      runId: string;
      sequence: number;
      namespace: string;
      input: FullAutoPlanInput;
      searchNodeBudget: number;
      assignment: readonly [string, string | undefined][];
      choices: readonly [string, readonly (string | undefined)[]][];
    };

export type AutoPlanTrialWorkerMessage =
  | { type: 'ready'; runId: string }
  | {
      type: 'result';
      runId: string;
      sequence: number;
      plan: AutoPlanResult;
      searchCost?: BattleCost;
      searchNodes?: number;
      itemChoices?: readonly [string, readonly (string | undefined)[]][];
    }
  | { type: 'error'; runId: string; sequence?: number; message: string };

export function serializeItemLoadoutChoices(
  choices: ItemLoadoutChoices,
): readonly [string, readonly (string | undefined)[]][] {
  return [...choices].map(([id, items]) => [id, [...items]]);
}
