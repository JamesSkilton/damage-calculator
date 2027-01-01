import type { BattlePlanMove } from 'domain/battlePlan';

const selfTargetingMoves = new Set([
  'Swords Dance',
  'Dragon Dance',
  'Bulk Up',
  'Hone Claws',
  'Nasty Plot',
  'Calm Mind',
  'Quiver Dance',
  'Work Up',
  'Agility',
  'Rock Polish',
  'Iron Defense',
  'Amnesia',
  'Shell Smash',
  'Recover',
  'Roost',
  'Soft-Boiled',
  'Slack Off',
  'Milk Drink',
  'Synthesis',
  'Moonlight',
  'Morning Sun',
  'Rest',
  'Protect',
  'Detect',
  'Endure',
  'Substitute',
  'Belly Drum',
  'Cosmic Power',
  'Stockpile',
  'Minimize',
  'Double Team',
  'Meditate',
]);

export function isKnownSelfTargetingMove(name: string): boolean {
  return selfTargetingMoves.has(name);
}
import type { BattleWeather } from 'domain/shared';

export type SemiInvulnerable =
  'air' | 'underground' | 'underwater' | 'vanished';

const chargingMoves: Record<string, SemiInvulnerable | null> = {
  Fly: 'air',
  Bounce: 'air',
  Dig: 'underground',
  Dive: 'underwater',
  'Shadow Force': 'vanished',
  'Phantom Force': 'vanished',
  'Razor Wind': null,
  'Skull Bash': null,
  'Solar Beam': null,
  'Solar Blade': null,
  'Sky Attack': null,
  'Freeze Shock': null,
  'Ice Burn': null,
  'Meteor Beam': null,
  'Electro Shot': null,
  Geomancy: null,
};

export function twoTurnMove(move: BattlePlanMove): boolean {
  return !move.useZ && !move.useMax && Object.hasOwn(chargingMoves, move.name);
}

export function semiInvulnerability(move: string): SemiInvulnerable | null {
  return chargingMoves[move] ?? null;
}

export function skipsChargeInWeather(
  move: string,
  weather?: BattleWeather,
): boolean {
  return (
    (['Solar Beam', 'Solar Blade'].includes(move) &&
      (weather === 'Sun' || weather === 'Harsh Sunshine')) ||
    (move === 'Electro Shot' &&
      (weather === 'Rain' || weather === 'Heavy Rain'))
  );
}

export function hitsSemiInvulnerable(
  move: string,
  state: SemiInvulnerable,
): boolean {
  switch (state) {
    case 'air':
      return [
        'Gust',
        'Twister',
        'Thunder',
        'Hurricane',
        'Sky Uppercut',
        'Smack Down',
        'Thousand Arrows',
      ].includes(move);
    case 'underground':
      return ['Earthquake', 'Magnitude', 'Fissure'].includes(move);
    case 'underwater':
      return ['Surf', 'Whirlpool'].includes(move);
    case 'vanished':
      return false;
  }
}

export function doublesAgainstSemiInvulnerable(
  move: string,
  state: SemiInvulnerable,
): boolean {
  return (
    (state === 'air' && ['Gust', 'Twister'].includes(move)) ||
    (state === 'underground' && ['Earthquake', 'Magnitude'].includes(move)) ||
    (state === 'underwater' && ['Surf', 'Whirlpool'].includes(move))
  );
}
