/**
 * Watches a search for one hand-built line. Only the player's moves and switches
 * are compared, since opponent moves and HP rolls legitimately differ between
 * the line and the states the search builds.
 */
import type { BattlePlanAction } from 'domain/battlePlan';

export interface LineStep {
  /** Turn number within the line, counting replacement turns. */
  turn: number;
  kind: 'move' | 'switch';
  /** Move name or incoming roster id; empty when the line records no move. */
  choice: string;
}

/** Limits a follower to one decision, searched from the line's own position. */
export interface LineCheckpoint {
  index: number;
  /** Number of line actions the search starts with. */
  historyLength: number;
}

export function lineSteps(actions: readonly BattlePlanAction[]): LineStep[] {
  const steps: LineStep[] = [];
  let turn = 1;
  let step: LineStep | undefined;
  let replacement = false;
  const close = () => {
    if (step && !replacement) steps.push(step);
    step = undefined;
  };
  for (const action of actions) {
    if (
      action.actor === 'attacker' &&
      (action.type === 'move' || action.type === 'switch')
    ) {
      step ??= {
        turn,
        kind: action.type,
        choice:
          action.type === 'move' ? action.move.name : action.targetPokemonId,
      };
    }
    if (action.type === 'end-turn') {
      replacement = Boolean(action.replacement);
      close();
      replacement = false;
      turn++;
    }
  }
  close();
  return steps;
}

export function createLineFollower(
  actions: readonly BattlePlanAction[],
  leadId: string,
  label: (rosterId: string) => string,
  checkpoint?: LineCheckpoint,
) {
  const steps = lineSteps(actions);
  const only = checkpoint?.index;
  // Before a switch, a state only counts if it stops after this decision or switches too.
  const compared =
    only === undefined
      ? steps.length
      : only + (steps[only + 1]?.kind === 'switch' ? 2 : 1);
  const notes = new Map<number, Map<string, number>>();
  let generated = 0;
  let kept = 0;
  let matchup:
    { prefix: readonly BattlePlanAction[]; leadId: string } | undefined;

  /** How many of the line's decisions these actions make, or null once they differ. */
  const depth = (
    candidate: readonly BattlePlanAction[],
    candidateLeadId: string,
  ) => {
    if (candidateLeadId !== leadId) return null;
    const made = lineSteps(candidate).slice(0, compared);
    return made.every(
      ({ kind, choice }, index) =>
        kind === steps[index]!.kind &&
        (!steps[index]!.choice || choice === steps[index]!.choice),
    )
      ? made.length
      : null;
  };
  const next = (
    candidate: readonly BattlePlanAction[],
    candidateLeadId: string,
  ) => {
    const matched = depth(candidate, candidateLeadId);
    const step = matched === null ? undefined : steps[matched];
    return step && { ...step, depth: matched! };
  };
  const describe = ({ kind, choice }: Pick<LineStep, 'kind' | 'choice'>) =>
    kind === 'switch'
      ? `switch to ${label(choice)}`
      : choice || '(no move recorded)';

  return {
    steps,
    leadId,
    label,
    only,
    historyLength: checkpoint?.historyLength ?? 0,
    depth,
    next,
    describe,
    describeActions: (candidate: readonly BattlePlanAction[]) =>
      lineSteps(candidate).map(describe).join(', '),
    note(at: number, message: string) {
      const messages = notes.get(at) ?? new Map<string, number>();
      messages.set(message, (messages.get(message) ?? 0) + 1);
      notes.set(at, messages);
    },
    generated(matched: number) {
      generated = Math.max(generated, matched);
    },
    kept(matched: number) {
      kept = Math.max(kept, matched);
    },
    /** Sets where the following matchup search starts from. */
    enterMatchup(
      prefix: readonly BattlePlanAction[],
      matchupLeadId: string,
    ): void {
      matchup = { prefix, leadId: matchupLeadId };
    },
    /** Matchup analysis also runs the move search; it must not be recorded. */
    leaveMatchup(): void {
      matchup = undefined;
    },
    nextInMatchup: (lineActions: readonly BattlePlanAction[]) =>
      matchup && next([...matchup.prefix, ...lineActions], matchup.leadId),
    report: () => ({ generated, kept, notes }),
  };
}

export type LineFollower = ReturnType<typeof createLineFollower>;

let active: LineFollower | undefined;

export const activeLineFollower = () => active;

/** The search is synchronous, so a scoped observer avoids threading it through every call. */
export function followLine<T>(follower: LineFollower, search: () => T): T {
  const previous = active;
  active = follower;
  try {
    return search();
  } finally {
    active = previous;
  }
}
