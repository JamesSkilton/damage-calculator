import type {
  BattlePlanAction,
  BattlePlanStepResult,
  BattlePlanRosterEntry,
} from 'domain/battlePlan';
import type {
  AutoPlanDecisionTraceEntry,
  AutoPlanInput,
  FullAutoPlanInput,
} from './autoPlan.types';
import type { BattleState } from './autoPlanState';

export function opponentMoveSelectionNote(
  input: Pick<AutoPlanInput, 'safety' | 'opponentMoves' | 'useRunAndBunAi'>,
): string | undefined {
  const selection = input.opponentMoves;
  if (!selection || input.safety !== 'no-death') return undefined;
  if (!input.useRunAndBunAi)
    throw new Error(
      'Opponent move probability settings require the Run & Bun AI.',
    );
  if (
    selection.mode === 'threshold' &&
    (!Number.isFinite(selection.minimumPercent) ||
      selection.minimumPercent < 0 ||
      selection.minimumPercent > 100)
  )
    throw new Error('Opponent move probability must be between 0 and 100%.');
  return selection.mode === 'most-likely'
    ? 'No-death checks only the most likely opponent moves (including ties); other moves may cause a faint.'
    : `No-death checks opponent moves with at least ${selection.minimumPercent}% predicted probability, or the most likely moves if none qualify; other moves may cause a faint.`;
}

export function accuracyNotes(actions: readonly BattlePlanAction[]): string[] {
  const notes = ['Assumes all moves hit; move accuracy is not modeled.'];
  let turn = 1;
  for (const action of actions) {
    if (action.type === 'move' && !action.move.skipped) {
      const accuracy = action.move.accuracy;
      if (typeof accuracy === 'number' && accuracy < 100) {
        const actor =
          action.actor === 'attacker' ? 'Your Pokémon' : 'The opponent';
        notes.push(
          `Turn ${turn}: ${actor}'s ${action.move.name} (${accuracy}% accuracy) is assumed to hit.`,
        );
      }
    } else if (action.type === 'end-turn' && !action.replacement) {
      turn++;
    }
  }
  return notes;
}

export function faintProbabilityNote(probability: number): string {
  const percent = probability * 100;
  const formatted = percent > 0 && percent < 0.05 ? '<0.1' : percent.toFixed(1);
  return `Estimated chance of a party faint from damage rolls and critical hits: ${formatted}%.`;
}

export function getRiskSourcesFromResults(
  results: readonly BattlePlanStepResult[],
): string[] {
  const sources = new Set<string>();
  let turn = 1;
  for (const step of results) {
    if (
      step.attackerHp.min === 0 &&
      step.action.actor === 'defender' &&
      step.action.type === 'move'
    ) {
      const damageType = step.action.move.isCrit
        ? 'critical hit'
        : 'damage roll';
      sources.add(
        `fainting to a ${damageType} from ${step.action.move.name} on turn ${turn}`,
      );
    }
    if (step.action.type === 'end-turn') turn++;
  }
  return [...sources];
}

export function getRiskSourcesFromTrace(
  trace?: readonly AutoPlanDecisionTraceEntry[],
): string[] {
  return [
    ...new Set(
      (trace ?? [])
        .filter(
          (entry) =>
            (entry.decision.startsWith('opponent response') ||
              entry.decision.startsWith('switch response')) &&
            entry.status === 'rejected' &&
            /faint|unsafe/i.test(entry.reason),
        )
        .map(
          (entry) =>
            `${entry.option.replace(/ \(.*$/, '')} is unsafe: ${entry.reason}`,
        ),
    ),
  ];
}

interface FullAutoPlanNotesInput {
  initialNotes: readonly string[];
  attackerRoster: FullAutoPlanInput['attackerRoster'];
  state: BattleState;
  searchNodeBudget: number;
  nodeBudgetReached: boolean;
  bossOpponent?: BattlePlanRosterEntry;
  answerSets: ReadonlyMap<string, readonly string[]>;
  startingAttackerId: string;
  finalLead: BattlePlanRosterEntry;
}

export function buildFullAutoPlanNotes({
  initialNotes,
  attackerRoster,
  state,
  searchNodeBudget,
  nodeBudgetReached,
  bossOpponent,
  answerSets,
  startingAttackerId,
  finalLead,
}: FullAutoPlanNotesInput): string[] {
  const notes = [...initialNotes];
  if (
    state.actions.some(
      (action) => action.type === 'move' && action.move.skipped,
    )
  ) {
    notes.push('Assumes at least one turn lost to sleep.');
  }
  notes.push(...state.notes);
  if (nodeBudgetReached) {
    notes.push(
      `Search reached its ${searchNodeBudget}-node budget; returning the best plan found so far.`,
    );
  }
  if (bossOpponent) {
    const bossAnswers = answerSets.get(bossOpponent.id) ?? [];
    if (bossAnswers.length === 0) {
      notes.push(
        `No safe answer was found for ${bossOpponent.label} in the matchup matrix.`,
      );
    } else if (bossAnswers.length < attackerRoster.length) {
      const answerLabels = bossAnswers
        .map((id) => attackerRoster.find((entry) => entry.id === id)?.label)
        .filter((label): label is string => label !== undefined);
      notes.push(
        `${bossOpponent.label} has the fewest initially estimated safe answers: ${answerLabels.join(', ')}.`,
      );
    }
  }
  notes.push(...accuracyNotes(state.actions));
  notes.push(faintProbabilityNote(state.faintProbability));
  if (state.leadId !== startingAttackerId) {
    notes.unshift(`Leads with ${finalLead.label}.`);
  }
  return notes;
}
