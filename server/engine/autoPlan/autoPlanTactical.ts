import { calculateBattleSpeed } from 'calc-runtime';
import type {
  BattlePlanAction,
  BattlePlanMove,
  BattlePlanRosterEntry,
} from 'domain/battlePlan';
import type { BattleCombatant } from 'domain/index';
import type { BattleStatBoosts } from 'domain/shared';
import { createBattlePlanResultSimulator } from '../battlePlan/battlePlanSimulation';
import { getMovePriority } from '../movePriority';
import { inflictsConfusion } from '../moveStatus';
import type {
  AutoPlanConditionalPlan,
  AutoPlanDecisionTraceEntry,
  AutoPlanInput,
} from './autoPlan.types';
import {
  MAX_TURNS,
  isBetter,
  lastAttackerHp,
  lastDefenderHp,
  lowestAttackerHp,
  matchupCost,
  topDistinctCandidates,
  type Candidate,
} from './autoPlanCandidates';
import { estimateLineFaintProbability, type AutoPlanLine } from './autoPlanHp';
import {
  CHOICE_ITEMS,
  FLINCH_MOVES,
  SETUP_MOVES,
  getCandidateItems,
  orderMovesForSearch,
  rankDefenderMoves,
  selectDefenderMoves,
  splitMoves,
  worstCaseMove,
} from './autoPlanMoves';

import { nextId } from './autoPlanActions';
import { activeLineFollower } from './autoPlanFollow';
import { recordDecision } from './autoPlanTrace';

const BEAM_WIDTH = 3;
const SETUP_BEAM_WIDTH = 2;
const MAX_ZERO_RISK_POLICY_NODES = 500;
const MAX_CHIP_TURNS = 2;
type Line = AutoPlanLine;

/** The rules for playing single turns of one matchup; null if either Pokémon is missing. */
export function createMatchupTurns(
  input: AutoPlanInput,
  item: string | undefined,
) {
  const { generation, field } = input;
  const attackerRoster = input.attackerRoster.map((entry) =>
    entry.id === input.attackerRosterId
      ? { ...entry, combatant: { ...entry.combatant, item } }
      : entry,
  );
  const attacker = { ...input.attacker, item };
  const attackerEntry = attackerRoster.find(
    (entry) => entry.id === input.attackerRosterId,
  );
  const defenderEntry = input.defenderRoster.find(
    (entry) => entry.id === input.defenderRosterId,
  );
  if (!attackerEntry || !defenderEntry) return null;

  const history = input.simulationHistory;
  const simulateIncrementally = createBattlePlanResultSimulator(
    history ?? {
      generation,
      attacker,
      defender: input.defender,
      field,
      actions: [],
      attackerRoster,
      defenderRoster: input.defenderRoster,
      attackerRosterId: input.attackerRosterId,
      defenderRosterId: input.defenderRosterId,
      initialPartyState: input.initialPartyState,
    },
  );
  const historyResults = history ? simulateIncrementally(history.actions) : [];
  const simulate = (actions: BattlePlanAction[]) =>
    history
      ? simulateIncrementally([...history.actions, ...actions]).slice(
          history.actions.length,
        )
      : simulateIncrementally(actions);

  const live = (
    entry: BattlePlanRosterEntry,
    side: 'attacker' | 'defender',
    line: Line,
  ): BattleCombatant => {
    const last = line.results.at(-1) ?? historyResults.at(-1);
    const hp = last
      ? side === 'attacker'
        ? last.attackerHp.max
        : last.defenderHp.max
      : input.initialPartyState?.[entry.id]?.hp.min;
    return {
      ...entry.combatant,
      currentHp: hp === undefined ? entry.combatant.currentHp : Math.max(1, hp),
      status:
        last && entry.id in last.statuses
          ? last.statuses[entry.id]
          : (input.initialPartyState?.[entry.id]?.status ??
            entry.combatant.status),
      boosts: last?.boosts[entry.id] ?? entry.combatant.boosts,
      types: last?.types[entry.id] ?? entry.combatant.types,
      abilityOn:
        entry.combatant.ability === 'Unburden' && last
          ? (last.unburdenActive[entry.id] ?? false)
          : entry.combatant.abilityOn,
      item:
        last?.items[entry.id] === 'consumed'
          ? undefined
          : last && entry.id in last.heldItems
            ? last.heldItems[entry.id]
            : entry.combatant.item,
    };
  };
  const speedOf = (
    combatant: BattleCombatant,
    side: 'attacker' | 'defender',
  ) => {
    try {
      return calculateBattleSpeed({ generation, combatant, field, side });
    } catch {
      return 0;
    }
  };

  const strict = input.safety === 'no-death' || input.safety === 'crit-safe';

  const pendingMove = (line: Line, id: string) =>
    (line.results.at(-1) ?? historyResults.at(-1))?.chargingMoves?.[id];

  const rankResponses = (line: Line) => {
    const last = line.results.at(-1);
    return rankDefenderMoves({
      generation,
      ai: live(defenderEntry, 'defender', line),
      player: live(attackerEntry, 'attacker', line),
      field: last?.field ?? field,
      aiMoves: input.defenderMoves.filter((move) => move.name),
      playerMoves: input.attackerMoves,
      firstTurnOut:
        (input.defenderFirstTurnOut ?? true) && line.actions.length === 0,
      berry:
        last?.eatenBerries[defenderEntry.id] ??
        historyResults.at(-1)?.eatenBerries[defenderEntry.id] ??
        'no',
      useRunAndBunAi: input.useRunAndBunAi,
      useCurrentTypes: Boolean(history),
      requireProbabilities:
        input.safety === 'no-death' && !!input.opponentMoves,
    });
  };

  const chooseDefenderMoves = (line: Line): BattlePlanMove[] => {
    const pending = pendingMove(line, defenderEntry.id);
    if (pending) return [pending];
    return selectDefenderMoves(
      rankResponses(line),
      input.safety,
      input.opponentMoves,
    );
  };

  /** Plays one turn: both sides act in speed/priority order, then the turn closes unless the fight ended. */
  const playTurnAgainstMove = (
    line: Line,
    attackerMove: BattlePlanMove,
    defenderName: string | undefined,
    setup?: Partial<BattleStatBoosts>,
    speedTieOrder?: 'attacker' | 'defender',
  ): { line: Line } | { reason: string } => {
    const selectedDefenderMove = input.defenderMoves.find(
      (move) => move.name === defenderName,
    );
    const defenderMove = selectedDefenderMove
      ? worstCaseMove(generation, selectedDefenderMove, input.safety)
      : undefined;
    const attackerPriority = getMovePriority(generation, attackerMove.name);
    const defenderPriority = defenderName
      ? getMovePriority(generation, defenderName)
      : 0;
    const attackerSpeed = speedOf(
      live(attackerEntry, 'attacker', line),
      'attacker',
    );
    const defenderSpeed = speedOf(
      live(defenderEntry, 'defender', line),
      'defender',
    );
    const attackerFirst =
      attackerPriority !== defenderPriority
        ? attackerPriority > defenderPriority
        : attackerSpeed !== defenderSpeed
          ? attackerSpeed > defenderSpeed
          : (speedTieOrder ??
              (input.safety === 'any' ? 'attacker' : 'defender')) ===
            'attacker';

    let current: Line = { ...line, defenderChoice: undefined };
    const order: ('attacker' | 'defender')[] = attackerFirst
      ? ['attacker', 'defender']
      : ['defender', 'attacker'];
    for (const actor of order) {
      const last = current.results.at(-1);
      // The side that was knocked out earlier this turn still gets its slot; the calc skips it.
      const down =
        !!last && (last.attackerHp.max === 0 || last.defenderHp.max === 0);
      let move = actor === 'attacker' ? attackerMove : defenderMove;
      if (!move) continue;
      if (actor === 'defender' && input.safety === 'crit-safe') {
        move = { ...move, isCrit: true };
      }
      let sleepServed = current.sleepServed;
      let skipped = false;
      const opponentAlreadyMoved = current.actions.at(-1)?.actor === 'defender';
      if (actor === 'attacker' && !down) {
        const status = last?.statuses[attackerEntry.id];
        const losesToStatus =
          input.safety === 'crit-safe' &&
          (status === 'par' ||
            status === 'frz' ||
            (current.confusionTurns ?? 0) > 0 ||
            (opponentAlreadyMoved &&
              !!defenderName &&
              inflictsConfusion(
                defenderName,
                attackerEntry.combatant.ability,
              )));
        const losesToFlinch =
          input.safety === 'crit-safe' &&
          opponentAlreadyMoved &&
          !!defenderName &&
          (FLINCH_MOVES.has(defenderName) ||
            (input.generation >= 4 &&
              live(defenderEntry, 'defender', current).ability === 'Stench') ||
            (input.generation >= 2 &&
              ["King's Rock", 'Razor Fang'].includes(
                live(defenderEntry, 'defender', current).item ?? '',
              ))) &&
          (last?.damage.max ?? 0) > 0 &&
          !['Inner Focus', 'Shield Dust'].includes(
            attackerEntry.combatant.ability ?? '',
          );
        if (
          (status === 'slp' &&
            (!sleepServed || input.safety === 'crit-safe')) ||
          losesToStatus ||
          losesToFlinch
        ) {
          move = { ...move, skipped: true };
          skipped = true;
          if (status === 'slp') sleepServed = true;
        } else if (status !== 'slp') {
          sleepServed = false;
        }
      }
      const actions: BattlePlanAction[] = [
        ...current.actions,
        { id: nextId(actor), actor, type: 'move', move: { ...move } },
      ];
      let results = simulate(actions);
      if (actor === 'defender' && !down) {
        const setup = SETUP_MOVES[move.name];
        if (setup) {
          const base =
            results.at(-1)?.boosts[defenderEntry.id] ??
            defenderEntry.combatant.boosts;
          const boosts = { ...base };
          for (const [stat, stages] of Object.entries(setup)) {
            const key = stat as keyof BattleStatBoosts;
            boosts[key] = Math.max(
              -6,
              Math.min(6, (boosts[key] ?? 0) + stages),
            );
          }
          actions.push({
            id: nextId('state'),
            actor: 'defender',
            type: 'state',
            source: 'turn',
            boosts,
          });
          results = simulate(actions);
        }
      }
      if (actor === 'attacker' && setup && !skipped && !down) {
        const base =
          results.at(-1)?.boosts[attackerEntry.id] ??
          attackerEntry.combatant.boosts;
        const boosts = { ...base };
        for (const [stat, stages] of Object.entries(setup)) {
          const key = stat as keyof BattleStatBoosts;
          boosts[key] = Math.max(-6, Math.min(6, (boosts[key] ?? 0) + stages));
        }
        actions.push({
          id: nextId('state'),
          actor: 'attacker',
          type: 'state',
          source: 'turn',
          boosts,
        });
        results = simulate(actions);
      }
      current = {
        ...current,
        actions,
        results,
        sleepServed,
        confusionTurns:
          actor === 'defender' &&
          input.safety === 'crit-safe' &&
          defenderName &&
          inflictsConfusion(defenderName, attackerEntry.combatant.ability)
            ? 5
            : actor === 'attacker' &&
                skipped &&
                (current.confusionTurns ?? 0) > 0
              ? (current.confusionTurns ?? 0) - 1
              : current.confusionTurns,
        setupUsed: current.setupUsed + (actor === 'attacker' && setup ? 1 : 0),
      };
    }

    const end = current.results.at(-1);
    if (!end || current.results.some((step) => step.error)) {
      return { reason: 'The simulated turn contains an unresolved action.' };
    }
    if (end.attackerHp.max === 0) {
      return { reason: 'The attacker faints during this turn.' };
    }
    // Every turn closes, even one that ends in a KO; the replacement then gets its own turn.
    const actions: BattlePlanAction[] = [
      ...current.actions,
      { id: nextId('end-turn'), actor: 'attacker', type: 'end-turn' },
    ];
    current = { ...current, actions, results: simulate(actions) };
    if (current.results.at(-1)!.attackerHp.max === 0) {
      return { reason: 'The attacker faints at the end of this turn.' };
    }
    if (strict && current.results.some((step) => step.attackerHp.min === 0)) {
      return {
        reason:
          'Rejected by the strict safety setting because some roll faints the attacker.',
      };
    }
    return { line: current };
  };

  return {
    attacker,
    attackerRoster,
    attackerEntry,
    defenderEntry,
    history,
    historyResults,
    live,
    speedOf,
    strict,
    pendingMove,
    rankResponses,
    chooseDefenderMoves,
    playTurnAgainstMove,
  };
}

export function searchWithItem(
  input: AutoPlanInput,
  item: string | undefined,
  damagingMoves: readonly BattlePlanMove[],
  setupMoves: readonly BattlePlanMove[],
  statusMoves: readonly BattlePlanMove[],
  trace?: AutoPlanDecisionTraceEntry[],
  topK = 1,
  maxTurns = MAX_TURNS,
): Candidate[] {
  const turns = createMatchupTurns(input, item);
  if (!turns) return [];
  const {
    attacker,
    attackerEntry,
    defenderEntry,
    live,
    speedOf,
    pendingMove,
    chooseDefenderMoves,
    playTurnAgainstMove,
  } = turns;
  const { generation, field } = input;
  const orderedDamagingMoves = orderMovesForSearch(
    generation,
    attacker,
    input.defender,
    field,
    damagingMoves,
    input.defenderMoves,
    Boolean(input.simulationHistory),
  );
  const playTurn = (
    line: Line,
    attackerMove: BattlePlanMove,
    setup?: Partial<BattleStatBoosts>,
  ): { line: Line } | { reason: string } => {
    const defenderMoves = chooseDefenderMoves(line);
    const responses = defenderMoves.length ? defenderMoves : [undefined];
    const branches = responses.flatMap((defenderMove) => {
      const defenderPriority = defenderMove
        ? getMovePriority(generation, defenderMove.name)
        : 0;
      const attackerPriority = getMovePriority(generation, attackerMove.name);
      const tied =
        defenderPriority === attackerPriority &&
        speedOf(live(attackerEntry, 'attacker', line), 'attacker') ===
          speedOf(live(defenderEntry, 'defender', line), 'defender');
      const orders: ('attacker' | 'defender' | undefined)[] =
        tied && input.safety === 'any' ? ['attacker', 'defender'] : [undefined];
      return orders.map((order) => {
        const branch = playTurnAgainstMove(
          line,
          attackerMove,
          defenderMove?.name,
          setup,
          order,
        );
        const branchLine = 'line' in branch ? branch.line : undefined;
        recordDecision(
          trace,
          `opponent response (${input.safety ?? 'any'}) on turn ${line.actions.filter((a) => a.type === 'end-turn').length + 1}`,
          `${defenderMove?.name ?? 'no move'}${order ? ` (${order} first on speed tie)` : ''}`,
          branchLine ? (lowestAttackerHp(branchLine) ?? 0) : 1_000_000,
          branchLine ? lowestAttackerHp(branchLine) : lowestAttackerHp(line),
          branchLine ? 'considered' : 'rejected',
          branchLine
            ? 'Response simulated for this safety tier.'
            : 'reason' in branch
              ? branch.reason
              : 'Unable to simulate this response.',
        );
        return branch;
      });
    });
    const failed = branches.find(
      (branch): branch is { reason: string } => !('line' in branch),
    );
    if (failed) {
      return { reason: failed.reason };
    }
    const surviving = branches.filter(
      (branch): branch is { line: Line } => 'line' in branch,
    );
    if (surviving.length === 0) {
      return {
        reason: 'Every considered opponent response faints the attacker.',
      };
    }
    return {
      line: surviving
        .map(({ line: branch }) => branch)
        .sort(
          (a, b) =>
            lowestAttackerHp(a)! - lowestAttackerHp(b)! ||
            lastDefenderHp(b) - lastDefenderHp(a),
        )[0]!,
    };
  };

  const follow = activeLineFollower();
  /** Records a move the line needs that the search does not even offer. */
  const noteMissingOption = (
    expected: ReturnType<NonNullable<typeof follow>['nextInMatchup']>,
    options: readonly { move: BattlePlanMove }[],
  ) => {
    if (
      expected?.kind === 'move' &&
      expected.choice &&
      !options.some(({ move }) => move.name === expected.choice)
    )
      follow!.note(
        expected.depth,
        `${expected.choice} is not offered as a move here (move filter, choice lock, or the one setup/status move already used).`,
      );
  };
  const locked = item !== undefined && CHOICE_ITEMS.has(item);
  const usableSetup = locked ? [] : setupMoves;
  const lineDecision = `move line (${input.attackerRosterId} vs ${input.defenderRosterId}; ${item ?? 'no item'})`;
  if (input.safety === 'crit-safe' || input.safety === 'no-death') {
    const initialLine: Line = {
      actions: [],
      results: [],
      sleepServed: false,
      setupUsed: 0,
      statusUsed: false,
      lockedMove: input.attackerLockedMove,
    };
    const chips: Candidate[] = [];
    if (input.allowChip) {
      let initialResponses: BattlePlanMove[] | undefined;
      for (const move of orderedDamagingMoves) {
        if (
          (initialLine.lockedMove && move.name !== initialLine.lockedMove) ||
          (move.name === 'Fake Out' && input.attackerFirstTurnOut === false)
        )
          continue;
        const responses = (initialResponses ??=
          chooseDefenderMoves(initialLine));
        const branches: { opponentMove: string; line: Line }[] = [];
        const expected = follow?.nextInMatchup(initialLine.actions);
        const noteChip = (reason: string) => {
          if (
            expected &&
            (!expected.choice || expected.choice === move.name) &&
            follow!.steps[expected.depth + 1]?.kind === 'switch'
          )
            follow!.note(
              expected.depth,
              `${move.name} then switching out is not kept: ${reason}`,
            );
        };
        for (const response of responses.length ? responses : [undefined]) {
          const result = playTurnAgainstMove(initialLine, move, response?.name);
          if (!('line' in result)) {
            noteChip(
              `against ${response?.name ?? 'no move'}: ${result.reason}`,
            );
            break;
          }
          const end = result.line.results.at(-1)!;
          const initialDefenderHp =
            input.defender.currentHp > 0
              ? input.defender.currentHp
              : end.maxHp.defender;
          if (
            end.defenderHp.min === 0 ||
            end.defenderHp.max >= initialDefenderHp
          ) {
            noteChip(
              end.defenderHp.min === 0
                ? 'some roll knocks the opponent out, so it is not a sure chip hit.'
                : 'it does not lower the opponent HP.',
            );
            break;
          }
          branches.push({
            opponentMove: response?.name ?? 'no move',
            line: result.line,
          });
        }
        if (branches.length !== Math.max(1, responses.length)) continue;
        const representative = branches.find(({ line }) =>
          branches.every(
            ({ line: other }) =>
              (lowestAttackerHp(line) ?? 0) <= (lowestAttackerHp(other) ?? 0) &&
              lastDefenderHp(line) >= lastDefenderHp(other),
          ),
        );
        if (!representative) {
          noteChip(
            'no single opponent response is the worst case for both your HP and theirs.',
          );
          continue;
        }
        const hpRisk = estimateLineFaintProbability(
          input,
          representative.line,
          input.attackerRosterId,
        );
        chips.push({
          attackerId: input.attackerRosterId,
          item,
          line: representative.line,
          outcome: 'no-ko',
          turns: 1,
          faintProbability: hpRisk.probability,
          hpDistribution: hpRisk.hpDistribution,
          chip: true,
          conditionalPlan: {
            turn: 1,
            attackerMove: move.name,
            responses: branches.map(({ opponentMove, line }) => ({
              opponentMove,
              actions: line.actions,
            })),
          },
          conditionalOutcomes: branches.map(({ line }) => line),
        });
      }
    }
    let policyNodes = 0;
    const solvePolicy = (
      line: Line,
      turn: number,
    ):
      | {
          line: Line;
          policy: AutoPlanConditionalPlan;
          turns: number;
          terminalLines: readonly Line[];
        }
      | undefined => {
      const expected = follow?.nextInMatchup(line.actions);
      if (turn > maxTurns || policyNodes++ >= MAX_ZERO_RISK_POLICY_NODES) {
        if (expected)
          follow!.note(
            expected.depth,
            `The matchup search hit its limit (${maxTurns} turns or ${MAX_ZERO_RISK_POLICY_NODES} positions).`,
          );
        return undefined;
      }
      const options: {
        move: BattlePlanMove;
        setup?: Partial<BattleStatBoosts>;
        status?: boolean;
      }[] = orderedDamagingMoves
        .filter(
          (move) =>
            (!line.lockedMove || move.name === line.lockedMove) &&
            (move.name !== 'Fake Out' ||
              ((input.attackerFirstTurnOut ?? true) &&
                line.actions.length === 0)),
        )
        .map((move) => ({ move }));
      const charging = pendingMove(line, attackerEntry.id);
      if (charging) {
        options.splice(0, options.length, { move: charging });
      }
      if (!charging && line.setupUsed === 0 && turn < maxTurns) {
        for (const move of usableSetup) {
          options.push({ move, setup: SETUP_MOVES[move.name] });
        }
      }
      if (!charging && !locked && !line.statusUsed) {
        for (const move of statusMoves) options.push({ move, status: true });
      }
      noteMissingOption(expected, options);
      let rankedResponses: BattlePlanMove[] | undefined;
      for (const [optionIndex, { move, setup, status }] of options.entries()) {
        const noteFailure = (reason: string) => {
          if (expected?.choice === move.name)
            follow!.note(expected.depth, `${move.name} rejected: ${reason}`);
        };
        const responses = (rankedResponses ??= chooseDefenderMoves(line));
        const considered = responses.length ? responses : [undefined];
        const branches: {
          opponentMove: string;
          actions: readonly BattlePlanAction[];
          next?: AutoPlanConditionalPlan;
          line: Line;
          turns: number;
          terminalLines: readonly Line[];
        }[] = [];
        let failed = false;
        for (const response of considered) {
          const result = playTurnAgainstMove(line, move, response?.name, setup);
          if (!('line' in result)) {
            failed = true;
            noteFailure(
              `against ${response?.name ?? 'no move'}: ${result.reason}`,
            );
            recordDecision(
              trace,
              `opponent response (${input.safety}) on turn ${turn}`,
              `${move.name} if opponent uses ${response?.name ?? 'no move'}`,
              1_000_000 + turn,
              lowestAttackerHp(line),
              'rejected',
              result.reason,
            );
            break;
          }
          const child = result.line;
          child.statusUsed ||= status ?? false;
          const responseTrace = recordDecision(
            trace,
            `opponent response (${input.safety}) on turn ${turn}`,
            `${move.name} if opponent uses ${response?.name ?? 'no move'}`,
            lowestAttackerHp(child) ?? 0,
            lowestAttackerHp(child),
            'considered',
            'The branch survives this opponent response.',
          );
          child.lockedMove = locked && !setup ? move.name : undefined;
          const won = child.results.at(-1)?.defenderHp.max === 0;
          const continuation = won ? undefined : solvePolicy(child, turn + 1);
          if (!won && !continuation) {
            failed = true;
            noteFailure(
              `against ${response?.name ?? 'no move'}, no follow-up was found that knocks out this opponent.`,
            );
            if (responseTrace) {
              responseTrace.reason =
                'Continuation unresolved within the tactical search limits.';
            }
            recordDecision(
              trace,
              `zero-risk policy turn ${turn}`,
              `${move.name} if opponent uses ${response?.name ?? 'no move'}`,
              1_000_000 + turn,
              lowestAttackerHp(child),
              'considered',
              'Continuation unresolved within the tactical search limits.',
            );
            break;
          }
          branches.push({
            opponentMove: response?.name ?? 'no move',
            actions: child.actions.slice(line.actions.length),
            next: continuation?.policy,
            line: continuation?.line ?? child,
            turns: continuation?.turns ?? turn,
            terminalLines: continuation?.terminalLines ?? [child],
          });
        }
        if (failed || branches.length !== considered.length) continue;
        if (
          expected?.kind === 'move' &&
          options
            .slice(optionIndex + 1)
            .some((option) => option.move.name === expected.choice)
        )
          follow!.note(
            expected.depth,
            `${expected.choice} was never tried: the planner stops at the first move that works, here ${move.name}.`,
          );
        const terminalLines = branches.flatMap(
          (branch) => branch.terminalLines,
        );
        const representative = [...terminalLines].sort(
          (a, b) =>
            (lowestAttackerHp(a) ?? 0) - (lowestAttackerHp(b) ?? 0) ||
            lastDefenderHp(b) - lastDefenderHp(a),
        )[0]!;
        recordDecision(
          trace,
          `zero-risk policy turn ${turn}`,
          move.name,
          Math.max(...branches.map((branch) => branch.turns)),
          lowestAttackerHp(representative),
          'selected',
          `Survives every considered response and guarantees a knockout in at most ${Math.max(...branches.map((branch) => branch.turns))} turns.`,
        );
        return {
          line: representative,
          policy: {
            turn,
            attackerMove: move.name,
            responses: branches.map(({ opponentMove, actions, next }) => ({
              opponentMove,
              actions,
              next,
            })),
          },
          turns: Math.max(...branches.map((branch) => branch.turns)),
          terminalLines,
        };
      }
      return undefined;
    };
    const policy = solvePolicy(initialLine, 1);
    if (!policy) return chips;
    const hpRisk = estimateLineFaintProbability(
      input,
      policy.line,
      input.attackerRosterId,
    );
    return [
      {
        attackerId: input.attackerRosterId,
        item,
        line: policy.line,
        outcome: 'guaranteed-ko',
        turns: policy.turns,
        faintProbability: hpRisk.probability,
        hpDistribution: hpRisk.hpDistribution,
        conditionalPlan: policy.policy,
        conditionalOutcomes: policy.terminalLines,
      },
      ...chips,
    ];
  }

  let beam: Line[] = [
    {
      actions: [],
      results: [],
      sleepServed: false,
      setupUsed: 0,
      statusUsed: false,
      lockedMove: input.attackerLockedMove,
      confusionTurns: 0,
    },
  ];
  let best: Candidate | undefined;
  let fallback: Line | undefined;
  let chipLine: Line | undefined;
  let chipTurn = 0;
  let bestTrace: AutoPlanDecisionTraceEntry | undefined;
  let fallbackTrace: AutoPlanDecisionTraceEntry | undefined;
  const branchTraces = new Map<Line, AutoPlanDecisionTraceEntry>();
  const found: Candidate[] = [];
  const candidateTraces = new Map<Candidate, AutoPlanDecisionTraceEntry>();

  for (let turn = 1; turn <= maxTurns; turn++) {
    const next: Line[] = [];
    for (const line of beam) {
      const options: {
        move: BattlePlanMove;
        setup?: Partial<BattleStatBoosts>;
        status?: boolean;
      }[] = orderedDamagingMoves
        .filter(
          (move) =>
            (!line.lockedMove || move.name === line.lockedMove) &&
            (move.name !== 'Fake Out' ||
              ((input.attackerFirstTurnOut ?? true) &&
                line.actions.length === 0)),
        )
        .map((move) => ({ move }));
      const charging = pendingMove(line, attackerEntry.id);
      if (charging) {
        options.splice(0, options.length, { move: charging });
      }
      if (!charging && line.setupUsed === 0 && turn < maxTurns) {
        for (const move of usableSetup) {
          options.push({ move, setup: SETUP_MOVES[move.name] });
        }
      }
      if (!charging && !locked && !line.statusUsed) {
        for (const move of statusMoves) options.push({ move, status: true });
      }
      const expected = follow?.nextInMatchup(line.actions);
      noteMissingOption(expected, options);
      for (const { move, setup, status } of options) {
        const result = playTurn(line, move, setup);
        if (!('line' in result)) {
          if (expected?.choice === move.name)
            follow!.note(
              expected.depth,
              `${move.name} rejected: ${result.reason}`,
            );
          recordDecision(
            trace,
            lineDecision,
            `${move.name}${setup ? ' (setup)' : ''}`,
            1_000_000 + turn,
            lowestAttackerHp(line),
            'rejected',
            result.reason,
          );
          continue;
        }
        const child = result.line;
        child.statusUsed ||= status ?? false;
        const branch = recordDecision(
          trace,
          lineDecision,
          `${move.name}${setup ? ' (setup)' : ''}`,
          turn * 10 +
            lastDefenderHp(child) / 1000 -
            (lowestAttackerHp(child) ?? 0) / 10000,
          lowestAttackerHp(child),
          'considered',
          'Simulated successfully; retained for candidate ranking.',
        );
        child.lockedMove = locked && !setup ? move.name : undefined;
        const defenderDown = child.results.at(-1)!.defenderHp.max === 0;
        if (defenderDown) {
          const safe = child.results.every((step) => step.attackerHp.min > 0);
          const hpRisk = estimateLineFaintProbability(
            input,
            child,
            input.attackerRosterId,
          );
          const candidate: Candidate = {
            attackerId: input.attackerRosterId,
            item,
            line: child,
            outcome: safe ? 'guaranteed-ko' : 'risky-ko',
            turns: turn,
            faintProbability: hpRisk.probability,
            hpDistribution: hpRisk.hpDistribution,
          };
          found.push(candidate);
          if (branch) candidateTraces.set(candidate, branch);
          const retained = topDistinctCandidates(
            found,
            topK,
            input.attacker.item,
            input.preferRemainingHp,
          );
          found.splice(0, found.length, ...retained);
          if (expected?.choice === move.name && !retained.includes(candidate))
            follow!.note(
              expected.depth,
              `${move.name} knocks out, but ${topK} other line(s) for this matchup ranked higher.`,
            );
          if (
            isBetter(
              candidate,
              best,
              input.attacker.item,
              input.preferRemainingHp,
            )
          ) {
            if (bestTrace) {
              bestTrace.status = 'rejected';
              bestTrace.reason = 'Superseded by a better line in this matchup.';
            }
            best = candidate;
            bestTrace = branch;
            if (branch) {
              branch.status = 'selected';
              branch.reason = `Best line so far: ${candidate.outcome} in ${turn} turn${turn === 1 ? '' : 's'}.`;
            }
          } else if (branch) {
            branch.status = 'rejected';
            branch.reason = 'A better line already exists in this matchup.';
          }
        } else {
          next.push(child);
          if (branch) branchTraces.set(child, branch);
          if (
            input.allowChip &&
            turn <= MAX_CHIP_TURNS &&
            child.setupUsed === 0 &&
            !child.statusUsed &&
            !pendingMove(child, attackerEntry.id) &&
            child.results.every((step) => step.attackerHp.min > 0) &&
            (!chipLine ||
              lastDefenderHp(child) < lastDefenderHp(chipLine) ||
              (lastDefenderHp(child) === lastDefenderHp(chipLine) &&
                lastAttackerHp(child) > lastAttackerHp(chipLine)))
          ) {
            chipLine = child;
            chipTurn = turn;
          }
        }
      }
    }
    if (topK === 1 && best?.outcome === 'guaranteed-ko') {
      for (const line of next) {
        const branch = branchTraces.get(line);
        if (branch && branch.status === 'considered') {
          branch.status = 'rejected';
          branch.reason = 'Search stopped after finding a guaranteed knockout.';
        }
      }
      break;
    }
    const byProgress = (a: Line, b: Line) =>
      lastDefenderHp(a) - lastDefenderHp(b) ||
      lastAttackerHp(b) - lastAttackerHp(a);
    // Setup lines deal no damage yet, so they get their own slots instead of competing on HP dealt.
    const nextBeam = [
      ...next
        .filter((line) => line.setupUsed === 0 && !line.statusUsed)
        .sort(byProgress)
        .slice(0, BEAM_WIDTH * topK),
      ...next
        .filter((line) => line.setupUsed > 0 && !line.statusUsed)
        .sort(byProgress)
        .slice(0, SETUP_BEAM_WIDTH * topK),
      ...next
        .filter((line) => line.statusUsed)
        .sort(byProgress)
        .slice(0, SETUP_BEAM_WIDTH * topK),
    ];
    const retained = new Set(nextBeam);
    for (const line of next) {
      // The search continues from this line only if the line still matches after it.
      const expected = follow?.nextInMatchup(line.actions);
      if (expected && !retained.has(line))
        follow!.note(
          expected.depth - 1,
          `Your line was pruned by the per-turn beam inside the matchup (keeps ${nextBeam.length} of ${next.length}, by opponent HP).`,
        );
      const branch = branchTraces.get(line);
      if (!branch || branch.status !== 'considered') continue;
      if (retained.has(line)) {
        branch.reason = 'Retained within the per-turn beam.';
      } else {
        branch.status = 'rejected';
        branch.reason = 'Pruned by the per-turn beam width.';
      }
    }
    beam = nextBeam;
    fallback = [...beam].sort(byProgress)[0] ?? fallback;
    fallbackTrace = fallback ? branchTraces.get(fallback) : fallbackTrace;
    if (beam.length === 0) break;
  }

  const fallbackHpRisk = fallback
    ? estimateLineFaintProbability(input, fallback, input.attackerRosterId)
    : undefined;
  const fallbackCandidate =
    fallback && fallbackHpRisk
      ? {
          attackerId: input.attackerRosterId,
          item,
          line: fallback,
          outcome: 'no-ko' as const,
          turns: MAX_TURNS,
          faintProbability: fallbackHpRisk.probability,
          hpDistribution: fallbackHpRisk.hpDistribution,
        }
      : undefined;
  const candidates = topDistinctCandidates(
    fallbackCandidate ? [...found, fallbackCandidate] : found,
    topK,
    input.attacker.item,
    input.preferRemainingHp,
  );
  const retainedCandidates = new Set(candidates);
  const chipNext = chipLine && follow?.nextInMatchup(chipLine.actions);
  const wanted = follow?.nextInMatchup([]);
  if (
    wanted?.kind === 'move' &&
    follow!.steps[wanted.depth + 1]?.kind === 'switch' &&
    !chipNext
  )
    follow!.note(
      wanted.depth,
      'Only one hit-then-switch line is kept per matchup (the most damage), and it is not yours.',
    );
  if (chipLine) {
    const chipRisk = estimateLineFaintProbability(
      input,
      chipLine,
      input.attackerRosterId,
    );
    candidates.push({
      attackerId: input.attackerRosterId,
      item,
      line: chipLine,
      outcome: 'no-ko',
      turns: chipTurn,
      faintProbability: chipRisk.probability,
      hpDistribution: chipRisk.hpDistribution,
      chip: true,
    });
  }
  for (const [candidate, candidateTrace] of candidateTraces) {
    if (!retainedCandidates.has(candidate)) {
      candidateTrace.status = 'rejected';
      candidateTrace.reason =
        'Not retained among the top distinct matchup outcomes.';
    } else if (candidate === candidates[0]) {
      candidateTrace.status = 'selected';
      candidateTrace.reason = `Best retained line: ${candidate.outcome} in ${candidate.turns} turn${candidate.turns === 1 ? '' : 's'}.`;
    } else {
      candidateTrace.status = 'considered';
      candidateTrace.reason =
        'Retained as an alternate distinct matchup outcome.';
    }
  }
  if (
    fallbackCandidate &&
    candidates.includes(fallbackCandidate) &&
    fallbackTrace
  ) {
    fallbackTrace.status =
      fallbackCandidate === candidates[0] ? 'selected' : 'considered';
    fallbackTrace.reason =
      fallbackCandidate === candidates[0]
        ? 'Selected as the highest-progress line within the search horizon.'
        : 'Retained as an alternate distinct no-knockout outcome.';
  }
  if (best && bestTrace && candidates[0] === best) {
    bestTrace.status = 'selected';
    bestTrace.reason = `Selected best line: ${best.outcome} in ${best.turns} turn${best.turns === 1 ? '' : 's'}.`;
  }
  return candidates;
}

export function planSegment(
  input: AutoPlanInput,
  items: readonly (string | undefined)[] | 'search',
  trace?: AutoPlanDecisionTraceEntry[],
  topK = 1,
): Candidate[] {
  const { damaging, setup, status } = splitMoves(
    input.generation,
    input.attackerMoves,
    input.defender.types,
  );
  if (damaging.length === 0) return [];
  const candidates =
    items === 'search'
      ? getCandidateItems(
          input,
          damaging.map((move) => move.name),
          input.availableItems,
        )
      : items;
  let best: Candidate | undefined;
  let bestItemTrace: AutoPlanDecisionTraceEntry | undefined;
  const found: Candidate[] = [];
  const chips: Candidate[] = [];
  for (const item of candidates) {
    const itemCandidates = searchWithItem(
      input,
      item,
      damaging,
      setup,
      status,
      trace,
      topK,
    );
    const candidate = itemCandidates.find((entry) => !entry.chip);
    chips.push(...itemCandidates.filter((entry) => entry.chip));
    found.push(...itemCandidates.filter((entry) => !entry.chip));
    const candidateCost = matchupCost(candidate);
    const entry = recordDecision(
      trace,
      'held item',
      item ?? 'no item',
      candidateCost,
      candidate ? lowestAttackerHp(candidate.line) : undefined,
      candidate ? 'considered' : 'rejected',
      candidate
        ? 'Scored against this matchup.'
        : 'No viable line with this item.',
    );
    if (
      candidate &&
      isBetter(candidate, best, input.attacker.item, input.preferRemainingHp)
    ) {
      if (bestItemTrace) {
        bestItemTrace.status = 'rejected';
        bestItemTrace.reason = 'Superseded by a better item and move line.';
      }
      best = candidate;
      bestItemTrace = entry;
      if (entry) {
        entry.status = 'selected';
        entry.reason = 'Best item and move line for this matchup so far.';
      }
    } else if (entry && candidate) {
      entry.status = 'rejected';
      entry.reason =
        'A better item and move line already exists for this matchup.';
    }
  }
  const results = topDistinctCandidates(
    found,
    topK,
    input.attacker.item,
    input.preferRemainingHp,
  );
  if (best && results[0] !== best && bestItemTrace) {
    bestItemTrace.status = 'considered';
    bestItemTrace.reason = 'Retained as an alternate distinct matchup outcome.';
  }
  return [...results, ...chips];
}
