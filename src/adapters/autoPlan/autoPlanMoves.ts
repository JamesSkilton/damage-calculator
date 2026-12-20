import type {
  BattleCombatant,
  BattleField,
  BattleGeneration,
} from 'domain/index';
import type { BattlePlanMove, BattlePlanRosterEntry } from 'domain/battlePlan';
import type { BattleStatBoosts } from 'domain/shared';
import { calculateBattleSpeed } from 'calc-runtime';
import { Generations } from 'calc-runtime/core/data/index';
import { toID } from 'calc-runtime/core/util';
import { cachedBattleCalcBreakdowns } from './autoPlanCache';
import { getMovePriority } from '../movePriority';
import { getInflictedStatus } from '../moveStatus';
import { predictAiGraph } from '../runAndBunAi';
import type { AutoPlanOpponentMoves, AutoPlanSafety } from './autoPlan.types';

export const CHOICE_ITEMS = new Set([
  'Choice Band',
  'Choice Specs',
  'Choice Scarf',
]);

export const FLINCH_MOVES = new Set([
  'Air Slash',
  'Astonish',
  'Bite',
  'Bone Club',
  'Dark Pulse',
  'Double Iron Bash',
  'Dragon Rush',
  'Extrasensory',
  'Fake Out',
  'Fire Fang',
  'Headbutt',
  'Heart Stamp',
  'Hyper Fang',
  'Ice Fang',
  'Icicle Crash',
  'Iron Head',
  'Needle Arm',
  'Rock Slide',
  'Rolling Kick',
  'Sky Attack',
  'Snore',
  'Stomp',
  'Steamroller',
  'Thunder Fang',
  'Twister',
  'Waterfall',
  'Zen Headbutt',
  'Zing Zap',
]);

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

export function moveTypeBoostItems(
  generation: BattleGeneration,
  moveNames: readonly string[],
): string[] {
  const data = Generations.get(generation);
  return [
    ...new Set(
      moveNames.flatMap((name) => {
        const move = data.moves.get(toID(name));
        const item =
          move?.category !== 'Status' && move?.type
            ? TYPE_BOOST_ITEMS[move.type]
            : undefined;
        return item ? [item] : [];
      }),
    ),
  ];
}

const STATUS_CURE_BERRIES: Record<string, string> = {
  slp: 'Chesto Berry',
  par: 'Cheri Berry',
  psn: 'Pecha Berry',
  tox: 'Pecha Berry',
  brn: 'Rawst Berry',
  frz: 'Aspear Berry',
};

/** Self-targeting stat moves the planner can't resolve itself; applied as a "Set state" correction. */
export const SETUP_MOVES: Record<string, Partial<BattleStatBoosts>> = {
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

export function plainMove(name: string): BattlePlanMove {
  return {
    name,
    isCrit: false,
    hits: 1,
    isStellarFirstUse: false,
    timesUsed: 1,
  };
}

export function entryMoves(entry: BattlePlanRosterEntry): BattlePlanMove[] {
  const moves =
    entry.moves.length > 0 ? entry.moves : entry.combatant.moves.map(plainMove);
  return moves.filter((move) => move.name.trim());
}

export function orderMovesForSearch(
  generation: BattleGeneration,
  attacker: BattleCombatant,
  defender: BattleCombatant,
  field: BattleField,
  moves: readonly BattlePlanMove[],
  opponentMoves: readonly BattlePlanMove[],
  useCurrentTypes = false,
): BattlePlanMove[] {
  const breakdowns = cachedBattleCalcBreakdowns({
    generation,
    attacker,
    defender,
    field,
    moves,
    attackerTypes: useCurrentTypes ? attacker.types : undefined,
    defenderTypes: useCurrentTypes ? defender.types : undefined,
  });
  let attackerSpeed = 0;
  let defenderSpeed = 0;
  try {
    attackerSpeed = calculateBattleSpeed({
      generation,
      combatant: attacker,
      field,
      side: 'attacker',
    });
    defenderSpeed = calculateBattleSpeed({
      generation,
      combatant: defender,
      field,
      side: 'defender',
    });
  } catch {
    // Missing speed inputs do not prevent damage-based move ordering.
  }
  const estimates = moves.map((move, index) => {
    const breakdown = breakdowns.find((entry) => entry.slotIndex === index);
    const damage = breakdown?.details?.possibleDamage.at(-1) ?? 0;
    const defenderHp =
      defender.currentHp > 0
        ? defender.currentHp
        : (breakdown?.details?.defenderMaxHp ?? Number.MAX_SAFE_INTEGER);
    const priority = getMovePriority(generation, move.name);
    const defenderPriority = Math.max(
      ...opponentMoves.map((candidate) =>
        getMovePriority(generation, candidate.name),
      ),
      0,
    );
    return {
      move,
      damage,
      knocksOut: damage >= defenderHp,
      movesFirst:
        priority > defenderPriority ||
        (priority === defenderPriority && attackerSpeed > defenderSpeed),
    };
  });
  return estimates
    .sort(
      (a, b) =>
        Number(b.knocksOut) - Number(a.knocksOut) ||
        Number(b.movesFirst) - Number(a.movesFirst) ||
        b.damage - a.damage,
    )
    .map(({ move }) => move);
}

/** Try every recognized owned item, or a generic shortlist when no bag is available. */
export function getCandidateItems(
  input: {
    generation: BattleGeneration;
    attacker: BattleCombatant;
    defenderMoves: readonly { name: string }[];
  },
  attackerMoveNames: readonly string[],
  available?: readonly { name: string; quantity: number }[],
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
  useCurrentTypes?: boolean;
  requireProbabilities?: boolean;
}

interface RankedDefenderMove {
  move: BattlePlanMove;
  score: number;
}

export function rankDefenderMoves(
  input: DefenderChoiceInput,
): RankedDefenderMove[] {
  const moves = input.aiMoves.filter(
    (move) => move.name !== 'Fake Out' || input.firstTurnOut,
  );
  if (moves.length === 0) return [];
  if (input.useRunAndBunAi) {
    const prediction = predictAiGraph(
      {
        generation: input.generation,
        ai: input.ai,
        player: input.player,
        field: input.field,
        aiHp: input.ai.currentHp,
        playerHp: input.player.currentHp,
        aiMoves: moves.map((move) => move.name),
        playerMoves: input.playerMoves.map((move) => move.name),
        firstTurnOut: input.firstTurnOut,
        aiBerryEaten: input.berry,
        useCombatantTypes: input.useCurrentTypes,
      },
      { cacheDamageBreakdowns: true },
    );
    if (input.requireProbabilities && prediction.unsupported.length) {
      throw new Error(
        `Cannot apply opponent move probabilities: ${prediction.unsupported.join('; ')}.`,
      );
    }
    const ranked = prediction.moves.flatMap((predictionMove) => {
      const move = moves.find(
        (candidate) => candidate.name === predictionMove.name,
      );
      return move ? [{ move, score: predictionMove.chance }] : [];
    });
    if (ranked.length) return ranked;
  }
  if (input.requireProbabilities) {
    throw new Error(
      'Cannot determine opponent move probabilities for this turn.',
    );
  }
  const breakdowns = cachedBattleCalcBreakdowns({
    generation: input.generation,
    attacker: input.ai,
    defender: input.player,
    field: input.field,
    moves,
    attackerTypes: input.useCurrentTypes ? input.ai.types : undefined,
    defenderTypes: input.useCurrentTypes ? input.player.types : undefined,
  });
  return breakdowns
    .map((breakdown) => ({
      move: moves[breakdown.slotIndex],
      damage: breakdown.details?.possibleDamage.at(-1) ?? 0,
    }))
    .filter((entry) => entry.move !== undefined)
    .sort((a, b) => b.damage - a.damage)
    .map(({ move, damage }) => ({ move: move!, score: damage }));
}

export function selectDefenderMoves(
  ranked: readonly RankedDefenderMove[],
  safety: AutoPlanSafety | undefined,
  selection?: AutoPlanOpponentMoves,
): BattlePlanMove[] {
  if (safety === 'crit-safe') return ranked.map(({ move }) => move);
  if (safety === 'no-death' && selection && ranked.length) {
    const highest = Math.max(...ranked.map(({ score }) => score));
    const cutoff =
      selection.mode === 'most-likely'
        ? highest
        : selection.minimumPercent / 100;
    const qualifying = ranked.filter(({ score }) => score >= cutoff);
    return (
      qualifying.length
        ? qualifying
        : ranked.filter(({ score }) => score === highest)
    ).map(({ move }) => move);
  }
  const limit = safety === 'no-death' ? 3 : 1;
  const selected = ranked.slice(0, limit);
  const cutoffScore = selected.at(-1)?.score;
  if (cutoffScore === undefined) return [];
  return ranked
    .filter((entry, index) => index < limit || entry.score === cutoffScore)
    .map(({ move }) => move);
}

export function worstCaseMove(
  generation: BattleGeneration,
  move: BattlePlanMove,
  safety: AutoPlanSafety | undefined,
): BattlePlanMove {
  if (safety === 'any') return move;
  const multihit = Generations.get(generation).moves.get(
    toID(move.name),
  )?.multihit;
  const maximumHits =
    typeof multihit === 'number'
      ? multihit
      : multihit
        ? Math.max(...multihit)
        : 1;
  return { ...move, hits: Math.max(move.hits, maximumHits) };
}

export function safetyTierLabel(tier: AutoPlanSafety): string {
  return tier === 'crit-safe'
    ? 'Zero risk'
    : tier === 'no-death'
      ? 'Less risk'
      : 'Risk';
}

export function unknownOpponentInfo(
  generation: BattleGeneration,
  roster: readonly BattlePlanRosterEntry[],
): string[] {
  return roster.flatMap((entry) => [
    ...(generation >= 3 && !entry.combatant.ability
      ? [`${entry.label}'s ability is unspecified`]
      : []),
  ]);
}

export function splitMoves(
  generation: BattleGeneration,
  moves: readonly BattlePlanMove[],
  targetTypes: readonly string[],
) {
  const data = Generations.get(generation);
  const damaging: BattlePlanMove[] = [];
  const setup: BattlePlanMove[] = [];
  const status: BattlePlanMove[] = [];
  for (const move of moves) {
    if (!move.name) continue;
    const category = data.moves.get(toID(move.name))?.category;
    if (category !== 'Status') damaging.push(move);
    else if (SETUP_MOVES[move.name]) setup.push(move);
    else {
      const inflicted = getInflictedStatus(
        generation,
        move.name,
        targetTypes,
        undefined,
      );
      // Sleep requires duration chance branches, which this search does not yet model.
      if (inflicted && inflicted !== 'slp') status.push(move);
    }
  }
  const categories = new Set(
    damaging.map((move) => data.moves.get(toID(move.name))?.category),
  );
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
  return { damaging, setup: relevant, status };
}
