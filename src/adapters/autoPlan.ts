import type {
  BattleCombatant,
  BattleField,
  BattleGeneration,
} from 'domain/index';
import type {
  BattlePlanAction,
  BattlePlanMove,
  BattlePlanPartyState,
  BattlePlanRosterEntry,
  BattlePlanStepResult,
} from 'domain/battlePlan';
import type { BattleStatBoosts } from 'domain/shared';
import { calculateBattleSpeed } from 'calc-runtime';
import { Generations } from 'calc-runtime/core/data/index';
import { toID } from 'calc-runtime/core/util';
import { buildBattlePlanResults } from './battlePlan';
import { buildBattleCalcBreakdowns } from './battleCalc';
import { getMovePriority } from './movePriority';
import { getInflictedStatus } from './moveStatus';
import { chooseAiSwitchIn, predictAiGraph } from './runAndBunAi';

const MAX_TURNS = 6;
const MAX_PARTY_SIZE = 6;
const BEAM_WIDTH = 3;
const SETUP_BEAM_WIDTH = 2;
const CHOICE_ITEMS = new Set(['Choice Band', 'Choice Specs', 'Choice Scarf']);
const TYPE_BOOST_ITEMS: Record<string, string> = {
  Normal: 'Silk Scarf',
  Fire: 'Charcoal',
  Water: 'Mystic Water',
  Electric: 'Magnet',
  Grass: 'Miracle Seed',
  Ice: 'Never-Melt Ice',
  Fighting: 'Black Belt',
  Poison: 'Poison Barb',
  Ground: 'Soft Sand',
  Flying: 'Sharp Beak',
  Psychic: 'Twisted Spoon',
  Bug: 'Silver Powder',
  Rock: 'Hard Stone',
  Ghost: 'Spell Tag',
  Dragon: 'Dragon Fang',
  Dark: 'Black Glasses',
  Steel: 'Metal Coat',
  Fairy: 'Fairy Feather',
};

const STATUS_CURE_BERRIES: Record<string, string> = {
  slp: 'Chesto Berry',
  par: 'Cheri Berry',
  psn: 'Pecha Berry',
  tox: 'Pecha Berry',
  brn: 'Rawst Berry',
  frz: 'Aspear Berry',
};

/** An item in the player's bag that the planner may hand to a party member. */
export interface AvailableItem {
  name: string;
  quantity: number;
}

/** Self-targeting stat moves the planner can't resolve itself; applied as a "Set state" correction. */
const SETUP_MOVES: Record<string, Partial<BattleStatBoosts>> = {
  'Swords Dance': { atk: 2 },
  'Dragon Dance': { atk: 1, spe: 1 },
  'Bulk Up': { atk: 1, def: 1 },
  'Hone Claws': { atk: 1 },
  'Nasty Plot': { spa: 2 },
  'Calm Mind': { spa: 1, spd: 1 },
  'Quiver Dance': { spa: 1, spd: 1, spe: 1 },
  'Work Up': { atk: 1, spa: 1 },
  Agility: { spe: 2 },
  'Rock Polish': { spe: 2 },
  'Iron Defense': { def: 2 },
  Amnesia: { spd: 2 },
  'Shell Smash': { atk: 2, spa: 2, spe: 2, def: -1, spd: -1 },
};

export interface AutoPlanInput {
  generation: BattleGeneration;
  attacker: BattleCombatant;
  defender: BattleCombatant;
  field: BattleField;
  attackerRoster: readonly BattlePlanRosterEntry[];
  defenderRoster: readonly BattlePlanRosterEntry[];
  attackerRosterId: string;
  defenderRosterId: string;
  attackerMoves: readonly BattlePlanMove[];
  defenderMoves: readonly BattlePlanMove[];
  /** Predict the defender's moves with the Run & Bun AI; otherwise it uses its hardest hit. */
  useRunAndBunAi: boolean;
  /** Risk the plan may take with fainting. Defaults to `any`. */
  safety?: AutoPlanSafety;
  /** Whether the attacker is on its first turn after switching in. Defaults to true. */
  attackerFirstTurnOut?: boolean;
  /** Whether the defender is on its first turn after switching in. Defaults to true. */
  defenderFirstTurnOut?: boolean;
  /** Party condition carried into a continued fight. */
  initialPartyState?: BattlePlanPartyState;
  /** Items the player owns. When given, only these (and the held item) are tried; otherwise a generic shortlist is. */
  availableItems?: readonly AvailableItem[];
}

export interface FullAutoPlanInput {
  generation: BattleGeneration;
  field: BattleField;
  attackerRoster: readonly BattlePlanRosterEntry[];
  defenderRoster: readonly BattlePlanRosterEntry[];
  attackerRosterId: string;
  defenderRosterId: string;
  useRunAndBunAi: boolean;
  initialPartyState?: BattlePlanPartyState;
  /** Keep the supplied lead when it remains alive. */
  lockStartingAttacker?: boolean;
  /** Risk the plan may take with fainting. Defaults to `any`. */
  safety?: AutoPlanSafety;
  /** Items the player owns; the planner hands them out across the party where they help. */
  availableItems?: readonly AvailableItem[];
}

/**
 * How much risk to the attacker's Pokémon a plan may take:
 * - `any`: prefer safe lines but accept ones where a damage roll could faint a Pokémon.
 * - `no-death`: reject any line where some damage roll could faint a Pokémon.
 * - `crit-safe`: as `no-death`, but opposing moves are also assumed to crit.
 */
export type AutoPlanSafety = 'any' | 'no-death' | 'crit-safe';

export type AutoPlanOutcome = 'guaranteed-ko' | 'risky-ko' | 'no-ko';

export interface AutoPlanResult {
  actions: BattlePlanAction[];
  /** Item the attacker should hold for this line (undefined means no item). */
  attackerItem: string | undefined;
  outcome: AutoPlanOutcome;
  turns: number;
  notes: string[];
  /** Held items the plan changes per party member (roster id → item, undefined for none). */
  itemChanges: Record<string, string | undefined>;
  /** Party member the full plan leads with. */
  startingAttackerId?: string;
}

interface Line {
  actions: BattlePlanAction[];
  results: BattlePlanStepResult[];
  /** The attacker has already lost its action to the current sleep. */
  sleepServed: boolean;
  setupUsed: number;
  lockedMove?: string;
  defenderChoice?: string;
}

interface Candidate {
  item: string | undefined;
  line: Line;
  outcome: AutoPlanOutcome;
  turns: number;
}

const OUTCOME_RANK: Record<AutoPlanOutcome, number> = {
  'guaranteed-ko': 0,
  'risky-ko': 1,
  'no-ko': 2,
};

let idCounter = 0;
const nextId = (prefix: string) => `${prefix}-auto-${++idCounter}`;

const plainMove = (name: string): BattlePlanMove => ({
  name,
  isCrit: false,
  hits: 1,
  isStellarFirstUse: false,
  timesUsed: 1,
});

function lastAttackerHp(line: Line): number {
  return line.results.at(-1)?.attackerHp.min ?? 0;
}

function lastDefenderHp(line: Line): number {
  return line.results.at(-1)?.defenderHp.max ?? 0;
}

function isBetter(
  a: Candidate,
  b: Candidate | undefined,
  currentItem?: string,
): boolean {
  if (!b) return true;
  if (OUTCOME_RANK[a.outcome] !== OUTCOME_RANK[b.outcome]) {
    return OUTCOME_RANK[a.outcome] < OUTCOME_RANK[b.outcome];
  }
  if (a.outcome === 'no-ko') {
    if (lastDefenderHp(a.line) !== lastDefenderHp(b.line)) {
      return lastDefenderHp(a.line) < lastDefenderHp(b.line);
    }
  } else if (a.turns !== b.turns) {
    return a.turns < b.turns;
  }
  if (lastAttackerHp(a.line) !== lastAttackerHp(b.line)) {
    return lastAttackerHp(a.line) > lastAttackerHp(b.line);
  }
  return a.item === currentItem && b.item !== currentItem;
}

function entryMoves(entry: BattlePlanRosterEntry): BattlePlanMove[] {
  const moves =
    entry.moves.length > 0 ? entry.moves : entry.combatant.moves.map(plainMove);
  return moves.filter((move) => move.name.trim());
}

/** Try every recognized owned item, or a generic shortlist when no bag is available. */
function getCandidateItems(
  input: {
    generation: BattleGeneration;
    attacker: BattleCombatant;
    defenderMoves: readonly { name: string }[];
  },
  attackerMoveNames: readonly string[],
  available?: readonly AvailableItem[],
): (string | undefined)[] {
  const { generation, attacker } = input;
  const data = Generations.get(generation);
  if (available) {
    const items: (string | undefined)[] = [attacker.item];
    const seen = new Set([toID(attacker.item ?? '')]);
    for (const item of available) {
      if (item.quantity <= 0) continue;
      const candidate = data.items.get(toID(item.name));
      if (!candidate || seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      items.push(candidate.name);
    }
    return items;
  }

  const moves = attackerMoveNames.map((name) => data.moves.get(toID(name)));
  const categories = new Set(moves.map((move) => move?.category));
  const names: string[] = [];
  if (categories.has('Physical')) names.push('Choice Band', 'Muscle Band');
  if (categories.has('Special')) names.push('Choice Specs', 'Wise Glasses');
  names.push('Choice Scarf', 'Life Orb', 'Expert Belt');
  for (const move of moves) {
    const boost = move?.type ? TYPE_BOOST_ITEMS[move.type] : undefined;
    if (boost) names.push(boost);
  }
  names.push('Leftovers', 'Oran Berry', 'Sitrus Berry');
  const inflicted = input.defenderMoves.map((move) =>
    getInflictedStatus(generation, move.name, attacker.types, undefined),
  );
  for (const status of new Set(inflicted)) {
    const berry = status && STATUS_CURE_BERRIES[status];
    if (berry) names.push(berry);
  }
  if (inflicted.some(Boolean)) names.push('Lum Berry');
  const seen = new Set<string | undefined>();
  const items: (string | undefined)[] = [];
  for (const name of [attacker.item, ...names]) {
    if (seen.has(name)) continue;
    seen.add(name);
    if (name && !data.items.get(toID(name))) continue;
    items.push(name);
  }
  return items;
}

interface DefenderChoiceInput {
  generation: BattleGeneration;
  ai: BattleCombatant;
  player: BattleCombatant;
  field: BattleField;
  aiMoves: readonly BattlePlanMove[];
  playerMoves: readonly BattlePlanMove[];
  firstTurnOut: boolean;
  berry: 'yes' | 'no' | 'maybe';
  useRunAndBunAi: boolean;
}

function pickDefenderMove(input: DefenderChoiceInput): string | undefined {
  const moves = input.aiMoves.filter(
    (move) => move.name !== 'Fake Out' || input.firstTurnOut,
  );
  const names = moves.map((move) => move.name);
  if (names.length === 0) return undefined;
  if (input.useRunAndBunAi) {
    const top = predictAiGraph({
      generation: input.generation,
      ai: input.ai,
      player: input.player,
      field: input.field,
      aiHp: input.ai.currentHp,
      playerHp: input.player.currentHp,
      aiMoves: names,
      playerMoves: input.playerMoves.map((move) => move.name),
      firstTurnOut: input.firstTurnOut,
      aiBerryEaten: input.berry,
    }).moves[0]?.name;
    if (top) return top;
  }
  const breakdowns = buildBattleCalcBreakdowns({
    generation: input.generation,
    attacker: input.ai,
    defender: input.player,
    field: input.field,
    moves,
  });
  let best = -1;
  let choice: string | undefined;
  for (const breakdown of breakdowns) {
    const damage = breakdown.details?.possibleDamage.at(-1) ?? 0;
    if (damage > best) {
      best = damage;
      choice = moves[breakdown.slotIndex]?.name;
    }
  }
  return choice ?? names[0];
}

function searchWithItem(
  input: AutoPlanInput,
  item: string | undefined,
  damagingMoves: readonly BattlePlanMove[],
  setupMoves: readonly BattlePlanMove[],
): Candidate | undefined {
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
  if (!attackerEntry || !defenderEntry) return undefined;

  const simulate = (actions: BattlePlanAction[]) =>
    buildBattlePlanResults({
      generation,
      attacker,
      defender: input.defender,
      field,
      actions,
      attackerRoster,
      defenderRoster: input.defenderRoster,
      attackerRosterId: input.attackerRosterId,
      defenderRosterId: input.defenderRosterId,
      initialPartyState: input.initialPartyState,
    });

  const live = (
    entry: BattlePlanRosterEntry,
    side: 'attacker' | 'defender',
    line: Line,
  ): BattleCombatant => {
    const last = line.results.at(-1);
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
      item:
        last?.items[entry.id] === 'consumed' ? undefined : entry.combatant.item,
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

  const chooseDefenderMove = (line: Line): string | undefined => {
    if (line.defenderChoice !== undefined) return line.defenderChoice;
    const last = line.results.at(-1);
    const choice = pickDefenderMove({
      generation,
      ai: live(defenderEntry, 'defender', line),
      player: live(attackerEntry, 'attacker', line),
      field: last?.field ?? field,
      aiMoves: input.defenderMoves.filter((move) => move.name),
      playerMoves: input.attackerMoves,
      firstTurnOut:
        (input.defenderFirstTurnOut ?? true) && line.actions.length === 0,
      berry: last?.eatenBerries[defenderEntry.id] ?? 'no',
      useRunAndBunAi: input.useRunAndBunAi,
    });
    line.defenderChoice = choice ?? '';
    return choice;
  };

  /** Plays one turn: both sides act in speed/priority order, then the turn closes unless the fight ended. */
  const playTurn = (
    line: Line,
    attackerMove: BattlePlanMove,
    setup?: Partial<BattleStatBoosts>,
  ): Line | undefined => {
    const defenderName = chooseDefenderMove(line);
    const defenderMove = input.defenderMoves.find(
      (move) => move.name === defenderName,
    );
    const attackerPriority = getMovePriority(generation, attackerMove.name);
    const defenderPriority = defenderName
      ? getMovePriority(generation, defenderName)
      : 0;
    const attackerFirst =
      attackerPriority !== defenderPriority
        ? attackerPriority > defenderPriority
        : speedOf(live(attackerEntry, 'attacker', line), 'attacker') >=
          speedOf(live(defenderEntry, 'defender', line), 'defender');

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
      if (actor === 'attacker' && !down) {
        const status = last?.statuses[attackerEntry.id];
        if (status === 'slp' && !sleepServed) {
          move = { ...move, skipped: true };
          skipped = true;
          sleepServed = true;
        } else if (status !== 'slp') {
          sleepServed = false;
        }
      }
      const actions: BattlePlanAction[] = [
        ...current.actions,
        { id: nextId(actor), actor, type: 'move', move: { ...move } },
      ];
      let results = simulate(actions);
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
        setupUsed: current.setupUsed + (actor === 'attacker' && setup ? 1 : 0),
      };
    }

    const end = current.results.at(-1);
    if (!end || current.results.some((step) => step.error)) return undefined;
    if (end.attackerHp.max === 0) return undefined;
    // Every turn closes, even one that ends in a KO; the replacement then gets its own turn.
    const actions: BattlePlanAction[] = [
      ...current.actions,
      { id: nextId('end-turn'), actor: 'attacker', type: 'end-turn' },
    ];
    current = { ...current, actions, results: simulate(actions) };
    if (current.results.at(-1)!.attackerHp.max === 0) return undefined;
    if (strict && current.results.some((step) => step.attackerHp.min === 0)) {
      return undefined;
    }
    return current;
  };

  const locked = item !== undefined && CHOICE_ITEMS.has(item);
  const usableSetup = locked ? [] : setupMoves;
  let beam: Line[] = [
    { actions: [], results: [], sleepServed: false, setupUsed: 0 },
  ];
  let best: Candidate | undefined;
  let fallback: Line | undefined;

  for (let turn = 1; turn <= MAX_TURNS; turn++) {
    const next: Line[] = [];
    for (const line of beam) {
      const options: {
        move: BattlePlanMove;
        setup?: Partial<BattleStatBoosts>;
      }[] = damagingMoves
        .filter(
          (move) =>
            (!line.lockedMove || move.name === line.lockedMove) &&
            (move.name !== 'Fake Out' ||
              ((input.attackerFirstTurnOut ?? true) &&
                line.actions.length === 0)),
        )
        .map((move) => ({ move }));
      if (line.setupUsed === 0 && turn < MAX_TURNS) {
        for (const move of usableSetup) {
          options.push({ move, setup: SETUP_MOVES[move.name] });
        }
      }
      for (const { move, setup } of options) {
        const child = playTurn(line, move, setup);
        if (!child) continue;
        child.lockedMove = locked && !setup ? move.name : undefined;
        const defenderDown = child.results.at(-1)!.defenderHp.max === 0;
        if (defenderDown) {
          const safe = child.results.every((step) => step.attackerHp.min > 0);
          const candidate: Candidate = {
            item,
            line: child,
            outcome: safe ? 'guaranteed-ko' : 'risky-ko',
            turns: turn,
          };
          if (isBetter(candidate, best, input.attacker.item)) best = candidate;
        } else {
          next.push(child);
        }
      }
    }
    if (best?.outcome === 'guaranteed-ko') break;
    const byProgress = (a: Line, b: Line) =>
      lastDefenderHp(a) - lastDefenderHp(b) ||
      lastAttackerHp(b) - lastAttackerHp(a);
    // Setup lines deal no damage yet, so they get their own slots instead of competing on HP dealt.
    beam = [
      ...next
        .filter((line) => line.setupUsed === 0)
        .sort(byProgress)
        .slice(0, BEAM_WIDTH),
      ...next
        .filter((line) => line.setupUsed > 0)
        .sort(byProgress)
        .slice(0, SETUP_BEAM_WIDTH),
    ];
    fallback = [...beam].sort(byProgress)[0] ?? fallback;
    if (beam.length === 0) break;
  }

  if (best) return best;
  return fallback
    ? { item, line: fallback, outcome: 'no-ko', turns: MAX_TURNS }
    : undefined;
}

function splitMoves(
  generation: BattleGeneration,
  moves: readonly BattlePlanMove[],
) {
  const data = Generations.get(generation);
  const damaging: BattlePlanMove[] = [];
  const setup: BattlePlanMove[] = [];
  for (const move of moves) {
    if (!move.name) continue;
    const category = data.moves.get(toID(move.name))?.category;
    if (category !== 'Status') damaging.push(move);
    else if (SETUP_MOVES[move.name]) setup.push(move);
  }
  const categories = new Set(
    damaging.map((move) => data.moves.get(toID(move.name))?.category),
  );
  // Only keep setup that boosts a stat the damaging moves actually use.
  const relevant = setup.filter((move) => {
    const stats = Object.keys(SETUP_MOVES[move.name]);
    return stats.some(
      (stat) =>
        stat === 'spe' ||
        (stat === 'atk' && categories.has('Physical')) ||
        (stat === 'spa' && categories.has('Special')) ||
        stat === 'def' ||
        stat === 'spd',
    );
  });
  return { damaging, setup: relevant };
}

function planSegment(
  input: AutoPlanInput,
  items: readonly (string | undefined)[] | 'search',
): Candidate | undefined {
  const { damaging, setup } = splitMoves(input.generation, input.attackerMoves);
  if (damaging.length === 0) return undefined;
  const candidates =
    items === 'search'
      ? getCandidateItems(
          input,
          damaging.map((move) => move.name),
          input.availableItems,
        )
      : items;
  let best: Candidate | undefined;
  for (const item of candidates) {
    const candidate = searchWithItem(input, item, damaging, setup);
    if (candidate && isBetter(candidate, best, input.attacker.item)) {
      best = candidate;
    }
  }
  return best;
}

/** Finds the attacker's move line and held item that beat the defender's active Pokémon soonest and most safely. */
export function buildAutoPlan(input: AutoPlanInput): AutoPlanResult {
  const empty: AutoPlanResult = {
    actions: [],
    attackerItem: input.attacker.item,
    outcome: 'no-ko',
    turns: 0,
    notes: ['No damaging moves to plan with.'],
    itemChanges: {},
  };
  const best = planSegment(input, 'search');
  if (!best) {
    return input.safety === 'no-death' || input.safety === 'crit-safe'
      ? {
          ...empty,
          notes: [
            'No risk-free line exists; try a less strict safety setting.',
          ],
        }
      : empty;
  }

  const notes: string[] = [];
  if (best.line.actions.some((a) => a.type === 'move' && a.move.skipped)) {
    notes.push('Assumes at least one turn lost to sleep.');
  }
  return {
    actions: best.line.actions,
    attackerItem: best.item,
    outcome: best.outcome,
    turns: best.turns,
    notes,
    itemChanges:
      best.item === input.attacker.item
        ? {}
        : { [input.attackerRosterId]: best.item },
  };
}

/** Lower is better: outcome first, then turns, then leftover opposing HP and the HP the attacker keeps. */
function matchupCost(candidate: Candidate | undefined): number {
  if (!candidate) return (OUTCOME_RANK['no-ko'] + 1) * 100 + MAX_TURNS * 20;
  return (
    OUTCOME_RANK[candidate.outcome] * 100 +
    candidate.turns * 10 +
    lastDefenderHp(candidate.line) / 1000 -
    lastAttackerHp(candidate.line) / 10000
  );
}

/**
 * Decides which owned items each party member should hold for the whole battle: every item is scored
 * against every opponent, then the biggest improvements are handed out until stock runs out.
 */
function assignLoadout(
  input: FullAutoPlanInput,
  available: readonly AvailableItem[] | undefined,
): { items: Map<string, string | undefined> } {
  const { generation } = input;
  const stock = available
    ? new Map(available.map((item) => [toID(item.name), item.quantity]))
    : undefined;
  const defenderMoves = input.defenderRoster.flatMap(entryMoves);
  const options: {
    entry: BattlePlanRosterEntry;
    item: string | undefined;
    gain: number;
  }[] = [];

  for (const entry of input.attackerRoster) {
    const moves = entryMoves(entry);
    const { damaging, setup } = splitMoves(generation, moves);
    if (damaging.length === 0) continue;
    const items = getCandidateItems(
      { generation, attacker: entry.combatant, defenderMoves },
      damaging.map((move) => move.name),
      available,
    );
    const costs = items.map((item) => ({
      item,
      cost: input.defenderRoster.reduce(
        (total, defender) =>
          total +
          matchupCost(
            searchWithItem(
              {
                generation,
                attacker: entry.combatant,
                defender: defender.combatant,
                field: input.field,
                attackerRoster: [entry],
                defenderRoster: [defender],
                attackerRosterId: entry.id,
                defenderRosterId: defender.id,
                attackerMoves: moves,
                defenderMoves: entryMoves(defender),
                useRunAndBunAi: input.useRunAndBunAi,
                safety: input.safety,
              },
              item,
              damaging,
              setup,
            ),
          ),
        0,
      ),
    }));
    const base = costs[0].cost;
    for (const { item, cost } of costs.slice(1)) {
      if (base - cost > 1e-9) options.push({ entry, item, gain: base - cost });
    }
  }

  const assigned = new Map<string, string | undefined>();
  options.sort((a, b) => b.gain - a.gain);
  for (const { entry, item, gain } of options) {
    const left = item ? (stock ? (stock.get(toID(item)) ?? 0) : Infinity) : 0;
    if (assigned.has(entry.id) || left <= 0 || gain <= 0) continue;
    stock?.set(toID(item!), left - 1);
    assigned.set(entry.id, item);
  }
  return { items: assigned };
}

interface BattleState {
  actions: BattlePlanAction[];
  results: BattlePlanStepResult[];
  attackerId: string;
  defenderId: string;
  attackerFirstTurnOut: boolean;
  defenderFirstTurnOut: boolean;
  /** Last known HP per roster id; absent means untouched. */
  hp: ReadonlyMap<string, number>;
  fainted: ReadonlySet<string>;
}

/**
 * Plans the whole battle one matchup at a time: each defender is beaten by the best available party
 * member (switching in costs a turn), and the AI's replacement is predicted after each KO.
 * Held items are chosen first from the player's bag, or from a generic shortlist when no bag is known.
 */
export function buildFullAutoPlan(input: FullAutoPlanInput): AutoPlanResult {
  const { generation } = input;
  const strict = input.safety === 'no-death' || input.safety === 'crit-safe';
  const findEntry = (roster: readonly BattlePlanRosterEntry[], id: string) =>
    roster.find((entry) => entry.id === id);
  const start = findEntry(input.attackerRoster, input.attackerRosterId);
  const opponent = findEntry(input.defenderRoster, input.defenderRosterId);
  const failed: AutoPlanResult = {
    actions: [],
    attackerItem: start?.combatant.item,
    outcome: 'no-ko',
    turns: 0,
    notes: ['Unable to calculate a plan.'],
    itemChanges: {},
  };
  if (!start || !opponent) return failed;

  const loadout = input.initialPartyState
    ? { items: new Map<string, string | undefined>() }
    : assignLoadout(input, input.availableItems);
  const attackerRoster = input.attackerRoster.map((entry) =>
    loadout.items.has(entry.id)
      ? {
          ...entry,
          combatant: { ...entry.combatant, item: loadout.items.get(entry.id) },
        }
      : entry,
  );
  input = { ...input, attackerRoster };
  const entryCost = (entry: BattlePlanRosterEntry) =>
    matchupCost(
      planSegment(
        {
          generation,
          attacker: entry.combatant,
          defender: opponent.combatant,
          field: input.field,
          attackerRoster: [entry],
          defenderRoster: [opponent],
          attackerRosterId: entry.id,
          defenderRosterId: opponent.id,
          attackerMoves: entryMoves(entry),
          defenderMoves: entryMoves(opponent),
          useRunAndBunAi: input.useRunAndBunAi,
          safety: input.safety,
          initialPartyState: input.initialPartyState,
        },
        [entry.combatant.item],
      ),
    );
  // Leading with the best matchup costs nothing, unlike switching to it on turn 1.
  const availableStarts = attackerRoster.filter((entry) => {
    const state = input.initialPartyState?.[entry.id];
    return !(state?.maxHp !== undefined && state.hp.max === 0);
  });
  if (availableStarts.length === 0) {
    return {
      ...failed,
      notes: ['No available party member can start this fight.'],
    };
  }
  let planStart =
    availableStarts.find((entry) => entry.id === start.id) ??
    availableStarts[0];
  let leadCost = entryCost(planStart);
  const startingState = input.initialPartyState?.[start.id];
  const canChooseLead =
    !input.lockStartingAttacker ||
    (startingState?.maxHp !== undefined && startingState.hp.max === 0);
  if (canChooseLead) {
    for (const entry of availableStarts) {
      if (entry.id === planStart.id) continue;
      const cost = entryCost(entry);
      if (cost < leadCost - 0.001) {
        planStart = entry;
        leadCost = cost;
      }
    }
  }
  let leadNote: string | undefined;
  if (planStart.id !== start.id) {
    input = { ...input, attackerRosterId: planStart.id };
    leadNote = `Leads with ${planStart.label}.`;
  }

  const simulate = (actions: BattlePlanAction[]) =>
    buildBattlePlanResults({
      generation,
      attacker: planStart.combatant,
      defender: opponent.combatant,
      field: input.field,
      actions,
      attackerRoster: input.attackerRoster,
      defenderRoster: input.defenderRoster,
      attackerRosterId: input.attackerRosterId,
      defenderRosterId: input.defenderRosterId,
      initialPartyState: input.initialPartyState,
    });

  const advance = (
    previous: BattleState,
    added: BattlePlanAction[],
    attackerId = previous.attackerId,
    defenderId = previous.defenderId,
  ): BattleState => {
    const actions = [...previous.actions, ...added];
    const results = simulate(actions);
    const last = results.at(-1);
    const hp = new Map(previous.hp);
    const fainted = new Set(previous.fainted);
    if (last) {
      if (last.attackerHp.max === 0) fainted.add(attackerId);
      else hp.set(attackerId, Math.max(1, last.attackerHp.min));
      if (last.defenderHp.max === 0) fainted.add(defenderId);
      else hp.set(defenderId, Math.max(1, last.defenderHp.max));
    }
    const defenderSwitchedIn = added.some(
      (action) => action.actor === 'defender' && action.type === 'switch',
    );
    const attackerSwitchedIn = added.some(
      (action) => action.actor === 'attacker' && action.type === 'switch',
    );
    const turnEnded = added.some(
      (action) => action.type === 'end-turn' && !action.replacement,
    );
    return {
      actions,
      results,
      attackerId,
      defenderId,
      attackerFirstTurnOut: attackerSwitchedIn
        ? true
        : turnEnded
          ? false
          : previous.attackerFirstTurnOut,
      defenderFirstTurnOut: defenderSwitchedIn
        ? true
        : turnEnded
          ? false
          : previous.defenderFirstTurnOut,
      hp,
      fainted,
    };
  };

  const snapshot = (
    entry: BattlePlanRosterEntry,
    state: BattleState,
  ): BattlePlanRosterEntry => {
    const last = state.results.at(-1);
    return {
      ...entry,
      combatant: {
        ...entry.combatant,
        currentHp: state.hp.get(entry.id) ?? entry.combatant.currentHp,
        status:
          last && entry.id in last.statuses
            ? last.statuses[entry.id]
            : (input.initialPartyState?.[entry.id]?.status ??
              entry.combatant.status),
        boosts: last?.boosts[entry.id] ?? entry.combatant.boosts,
        item:
          last?.items[entry.id] === 'consumed'
            ? undefined
            : entry.combatant.item,
      },
    };
  };

  const defenderMoveFor = (state: BattleState) => {
    const ai = findEntry(input.defenderRoster, state.defenderId)!;
    const player = findEntry(input.attackerRoster, state.attackerId)!;
    const aiLive = snapshot(ai, state).combatant;
    const playerLive = snapshot(player, state).combatant;
    const aiMoves = entryMoves(ai);
    const name = pickDefenderMove({
      generation,
      ai: aiLive,
      player: playerLive,
      field: state.results.at(-1)?.field ?? input.field,
      aiMoves,
      playerMoves: entryMoves(player),
      firstTurnOut: state.defenderFirstTurnOut,
      berry: state.results.at(-1)?.eatenBerries[ai.id] ?? 'no',
      useRunAndBunAi: input.useRunAndBunAi,
    });
    return aiMoves.find((move) => move.name === name);
  };

  const alive = (
    roster: readonly BattlePlanRosterEntry[],
    state: BattleState,
  ) => roster.filter((entry) => !state.fainted.has(entry.id));
  const carriedPartyIds = new Set(
    input.initialPartyState
      ? input.attackerRoster
          .filter((entry) => entry.source === 'party')
          .map((entry) => entry.id)
      : [],
  );
  if (input.initialPartyState) carriedPartyIds.add(input.attackerRosterId);

  let state: BattleState = {
    actions: [],
    results: [],
    attackerId: input.attackerRosterId,
    defenderId: input.defenderRosterId,
    attackerFirstTurnOut: true,
    defenderFirstTurnOut: true,
    hp: new Map(
      Object.entries(input.initialPartyState ?? {}).map(([id, member]) => [
        id,
        member.maxHp !== undefined && member.hp.max === 0
          ? 0
          : Math.max(1, member.hp.min),
      ]),
    ),
    fainted: new Set(
      Object.entries(input.initialPartyState ?? {})
        .filter(
          ([, member]) => member.maxHp !== undefined && member.hp.max === 0,
        )
        .map(([id]) => id),
    ),
  };
  const notes: string[] = [];
  if (input.initialPartyState) {
    notes.push('Carried HP, status, and held-item condition are preserved.');
  } else if (loadout.items.size === 0) {
    notes.push(
      input.availableItems
        ? 'No item in your bag improves on what the party already holds.'
        : 'Current held items already suit the plan.',
    );
  } else if (!input.availableItems) {
    notes.push('No bag is loaded, so item stock is treated as unlimited.');
  }
  if (leadNote) notes.unshift(leadNote);
  let outcome: AutoPlanOutcome = 'guaranteed-ko';
  const limit = (input.attackerRoster.length + input.defenderRoster.length) * 4;

  for (let iteration = 0; iteration < limit; iteration++) {
    const defenderLeft = alive(input.defenderRoster, state);
    const usedAttackerIds = new Set([
      ...carriedPartyIds,
      planStart.id,
      ...state.actions.flatMap((action) =>
        action.actor === 'attacker' && action.type === 'switch'
          ? [action.targetPokemonId]
          : [],
      ),
    ]);
    const attackerLeft = alive(input.attackerRoster, state).filter(
      (entry) =>
        usedAttackerIds.has(entry.id) || usedAttackerIds.size < MAX_PARTY_SIZE,
    );
    if (defenderLeft.length === 0) break;
    if (attackerLeft.length === 0) {
      notes.push('Every party member faints before the battle is won.');
      outcome = 'no-ko';
      break;
    }

    // A KO closes the turn: the fainted side(s) send in a replacement before anyone attacks.
    const attackerFainted = state.fainted.has(state.attackerId);
    if (state.fainted.has(state.defenderId)) {
      const player = snapshot(
        findEntry(input.attackerRoster, state.attackerId)!,
        state,
      ).combatant;
      const candidates = defenderLeft.map((entry) => snapshot(entry, state));
      const ranked = input.useRunAndBunAi
        ? chooseAiSwitchIn({
            generation,
            player,
            playerHp: player.currentHp,
            playerMoves: entryMoves(
              findEntry(input.attackerRoster, state.attackerId)!,
            ).map((move) => move.name),
            field: state.results.at(-1)?.field ?? input.field,
            candidates: candidates.map((entry) => ({
              id: entry.id,
              combatant: entry.combatant,
              moves: entry.moves.map((move) => move.name),
            })),
          })
        : [];
      const nextDefender = ranked[0]?.id ?? defenderLeft[0].id;
      const added: BattlePlanAction[] = [
        {
          id: nextId('defender'),
          actor: 'defender',
          type: 'switch',
          targetPokemonId: nextDefender,
        },
      ];
      let nextAttacker = state.attackerId;
      if (attackerFainted) {
        nextAttacker = attackerLeft[0].id;
        added.push({
          id: nextId('attacker'),
          actor: 'attacker',
          type: 'switch',
          targetPokemonId: nextAttacker,
        });
      }
      added.push({
        id: nextId('end-turn'),
        actor: 'attacker',
        type: 'end-turn',
        replacement: true,
      });
      state = advance(state, added, nextAttacker, nextDefender);
      continue;
    }

    const defenderEntry = findEntry(input.defenderRoster, state.defenderId)!;
    let best: { candidate: Candidate; state: BattleState } | undefined;
    const attackers = [
      ...attackerLeft.filter((entry) => entry.id === state.attackerId),
      ...attackerLeft.filter((entry) => entry.id !== state.attackerId),
    ];
    for (const entry of attackers) {
      const switching = entry.id !== state.attackerId;
      let trial = state;
      if (switching) {
        const incoming: BattlePlanAction[] = [
          {
            id: nextId('attacker'),
            actor: 'attacker',
            type: 'switch',
            targetPokemonId: entry.id,
          },
        ];
        if (attackerFainted) {
          incoming.push({
            id: nextId('end-turn'),
            actor: 'attacker',
            type: 'end-turn',
            replacement: true,
          });
        } else {
          const hit = defenderMoveFor(state);
          if (hit) {
            incoming.push({
              id: nextId('defender'),
              actor: 'defender',
              type: 'move',
              move: {
                ...hit,
                isCrit: input.safety === 'crit-safe' || hit.isCrit,
              },
            });
          }
          incoming.push({
            id: nextId('end-turn'),
            actor: 'attacker',
            type: 'end-turn',
          });
        }
        trial = advance(state, incoming, entry.id, state.defenderId);
        if (trial.fainted.has(entry.id)) continue;
        if (strict && trial.results.some((step) => step.attackerHp.min === 0)) {
          continue;
        }
        if (trial.fainted.has(state.defenderId)) continue;
      }

      const attackerSnapshot = snapshot(entry, trial);
      const defenderSnapshot = snapshot(defenderEntry, trial);
      const segment = planSegment(
        {
          generation,
          attacker: attackerSnapshot.combatant,
          defender: defenderSnapshot.combatant,
          field: trial.results.at(-1)?.field ?? input.field,
          attackerRoster: [attackerSnapshot],
          defenderRoster: [defenderSnapshot],
          attackerRosterId: entry.id,
          defenderRosterId: defenderEntry.id,
          attackerMoves: entryMoves(entry),
          defenderMoves: entryMoves(defenderEntry),
          useRunAndBunAi: input.useRunAndBunAi,
          safety: input.safety,
          attackerFirstTurnOut: trial.attackerFirstTurnOut,
          defenderFirstTurnOut: trial.defenderFirstTurnOut,
          initialPartyState:
            trial.actions.length === 0 ? input.initialPartyState : undefined,
        },
        [attackerSnapshot.combatant.item],
      );
      if (!segment) continue;
      const candidate: Candidate = {
        ...segment,
        turns: segment.turns + (switching ? 1 : 0),
      };
      if (isBetter(candidate, best?.candidate)) {
        best = { candidate, state: trial };
      }
    }

    if (!best) {
      notes.push(
        strict
          ? 'No risk-free line exists against the next opponent; try a less strict safety setting.'
          : 'No party member can make progress against the next opponent.',
      );
      outcome = 'no-ko';
      break;
    }
    const hpBefore = state.hp.get(state.defenderId);
    state = advance(best.state, best.candidate.line.actions);
    if (best.candidate.outcome !== 'guaranteed-ko') {
      outcome =
        outcome === 'no-ko' || best.candidate.outcome === 'no-ko'
          ? 'no-ko'
          : 'risky-ko';
    }
    if (best.candidate.outcome === 'no-ko') {
      const opponent = findEntry(input.defenderRoster, state.defenderId)!;
      notes.push(
        `${opponent.label} was not knocked out within ${MAX_TURNS} turns; the plan keeps going.`,
      );
      // Carrying on only helps while the opponent is actually losing HP.
      const hpAfter = state.hp.get(state.defenderId);
      if (
        !state.fainted.has(state.defenderId) &&
        hpBefore !== undefined &&
        hpAfter !== undefined &&
        hpAfter >= hpBefore
      ) {
        notes.push('No further progress is possible against this opponent.');
        break;
      }
    }
  }

  // A slow matchup that was eventually won still counts as a won battle, just not a guaranteed one.
  if (outcome === 'no-ko' && alive(input.defenderRoster, state).length === 0) {
    outcome = 'risky-ko';
  }
  if (state.actions.some((a) => a.type === 'move' && a.move.skipped)) {
    notes.push('Assumes at least one turn lost to sleep.');
  }
  return {
    actions: state.actions,
    attackerItem: planStart.combatant.item,
    outcome,
    turns: state.actions.filter((a) => a.type === 'end-turn').length,
    notes,
    itemChanges: Object.fromEntries(loadout.items),
    startingAttackerId: planStart.id,
  };
}
