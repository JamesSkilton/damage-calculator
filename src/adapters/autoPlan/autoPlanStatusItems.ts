import { toID } from 'calc-runtime/core/util';
import type { BattleStatusName } from 'domain/shared';
import type { BattlePlanRosterEntry } from 'domain/battlePlan';
import { getInflictedStatus, inflictsConfusion } from '../moveStatus';
import { entryMoves } from './autoPlanMoves';
import type { FullAutoPlanInput } from './autoPlan.types';

type Threat = BattleStatusName | 'confusion';

const BERRY_STATUSES: Record<string, readonly Threat[]> = {
  cheriberry: ['par'],
  chestoberry: ['slp'],
  pechaberry: ['psn', 'tox'],
  rawstberry: ['brn'],
  aspearberry: ['frz'],
  persimberry: ['confusion'],
  lumberry: ['par', 'slp', 'psn', 'tox', 'brn', 'frz', 'confusion'],
};

// Only classify moves and abilities whose status effects are known. Unknowns
// must not cause an otherwise useful berry to disappear from the search.
const SAFE_OPPONENT_MOVES = new Set(
  [
    'Tackle',
    'Quick Attack',
    'Take Down',
    'Double Kick',
    'Dig',
    'Outrage',
    'Thrash',
    'Stomping Tantrum',
    'Smelling Salts',
    'Bulk Up',
    'Rock Smash',
    'Knock Off',
    'Dual Wingbeat',
    'Pin Missile',
  ].map(toID),
);
const SAFE_OPPONENT_ABILITIES = new Set(
  [
    'Inner Focus',
    'Fluffy',
    'Defiant',
    'Swarm',
    'Overgrow',
    'Blaze',
    'Torrent',
    'Swift Swim',
    'Rain Dish',
    'Iron Fist',
    'Strong Jaw',
    'Heavy Metal',
    'Mega Launcher',
    'Hustle',
    'Vital Spirit',
    'Oblivious',
    'Rough Skin',
    'Intimidate',
    'Pressure',
    'Keen Eye',
    'Guts',
  ].map(toID),
);
const SAFE_ATTACKER_ABILITIES = new Set([
  ...SAFE_OPPONENT_ABILITIES,
  ...['Flame Body', 'Effect Spore', 'Poison Point', 'Static'].map(toID),
]);
const BERRY_INTERACTION_MOVES = new Set(
  ['Fling', 'Natural Gift', 'Recycle', 'Stuff Cheeks', 'Teatime', 'Belch'].map(
    toID,
  ),
);

export function statusBerryFilter(
  input: FullAutoPlanInput,
): (entry: BattlePlanRosterEntry, item: string | undefined) => boolean {
  const keepAll = () => true;
  if (input.continuationActions !== undefined) return keepAll;
  const opponents = [
    ...input.defenderRoster,
    ...(input.futureDefenderRoster ?? []),
  ];
  if (opponents.length === 0) return keepAll;

  const threats = new Set<Threat>();
  for (const opponent of opponents) {
    if (!SAFE_OPPONENT_ABILITIES.has(toID(opponent.combatant.ability ?? '')))
      return keepAll;
    const moves = entryMoves(opponent);
    if (moves.length === 0) return keepAll;
    for (const move of moves) {
      const id = toID(move.name);
      if (id === 'bodyslam' || id === 'forcepalm') {
        threats.add('par');
        continue;
      }
      const status = getInflictedStatus(
        input.generation,
        move.name,
        [],
        undefined,
      );
      if (status) {
        threats.add(status);
      } else if (inflictsConfusion(move.name, undefined)) {
        threats.add('confusion');
      } else if (!SAFE_OPPONENT_MOVES.has(id)) {
        return keepAll;
      }
    }
  }

  return (entry, item) => {
    const statuses = BERRY_STATUSES[toID(item ?? '')];
    if (!statuses || toID(item ?? '') === toID(entry.combatant.item ?? ''))
      return true;
    if (!SAFE_ATTACKER_ABILITIES.has(toID(entry.combatant.ability ?? '')))
      return true;
    const moves = entryMoves(entry);
    if (
      moves.length === 0 ||
      moves.some((move) => BERRY_INTERACTION_MOVES.has(toID(move.name)))
    )
      return true;
    const currentStatus =
      input.initialPartyState?.[entry.id]?.status ?? entry.combatant.status;
    if (currentStatus && statuses.includes(currentStatus)) return true;
    if (
      statuses.includes('slp') &&
      moves.some((move) => toID(move.name) === 'rest')
    )
      return true;
    if (
      statuses.includes('confusion') &&
      moves.some((move) =>
        ['outrage', 'thrash', 'petaldance', 'ragingfury'].includes(
          toID(move.name),
        ),
      )
    )
      return true;
    return statuses.some((status) => threats.has(status));
  };
}
