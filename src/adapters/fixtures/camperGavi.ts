import type { BattleCombatant } from 'domain/index';
import type { BattlePlanRosterEntry } from 'domain/battlePlan';
import type { FullAutoPlanInput } from '../autoPlan';
import { createTeamDraft } from '../../components/combatant/shared/combatantDraft';
import { createBattleFieldDraft } from '../../components/combatant/shared/battleFieldDraft';

const base = {
  ...createTeamDraft(9).attacker,
  gender: undefined,
  teratype: undefined,
  item: undefined,
};

function makeEntry(spec: {
  id: string;
  label: string;
  source: string;
  combatant: Partial<BattleCombatant>;
  moves: { name: string; hits: number }[];
}): BattlePlanRosterEntry {
  return {
    ...spec,
    combatant: { ...base, ...spec.combatant },
    moves: spec.moves.map(({ name, hits }) => ({
      name,
      hits,
      isCrit: false,
      useZ: false,
      useMax: false,
      isStellarFirstUse: false,
      timesUsed: 1,
    })),
  };
}

export const camperGavi: FullAutoPlanInput = {
  generation: 9,
  field: {
    ...createBattleFieldDraft(9),
    moveBasePowers: {
      absorb: 40,
      astonish: 40,
      chargebeam: 40,
      frustration: 102,
      lick: 40,
      megadrain: 60,
      mistyexplosion: 200,
      octazooka: 80,
      return: 102,
    },
  },
  // prettier-ignore
  attackerRoster: [
    makeEntry({"id":"player-0","label":"Diggersby","source":"box","combatant":{"name":"Diggersby","species":"Diggersby","level":21,"ability":"Cheek Pouch","item":"Pecha Berry","nature":"Hardy","types":["Normal","Ground"],"ivs":{"hp":3,"atk":17,"def":8,"spa":10,"spd":23,"spe":22},"moves":["Take Down","Double Kick","Quick Attack","Dig"]},"moves":[{"name":"Take Down","hits":1},{"name":"Double Kick","hits":2},{"name":"Quick Attack","hits":1},{"name":"Dig","hits":1}]}),
    makeEntry({"id":"player-1","label":"Lombre","source":"party","combatant":{"name":"Lombre","species":"Lombre","level":21,"ability":"Rain Dish","nature":"Jolly","types":["Water","Grass"],"ivs":{"hp":2,"atk":26,"def":7,"spa":8,"spd":26,"spe":24},"moves":["Astonish","Fake Out","Mega Drain","Bubble Beam"]},"moves":[{"name":"Astonish","hits":1},{"name":"Fake Out","hits":1},{"name":"Mega Drain","hits":1},{"name":"Bubble Beam","hits":1}]}),
    makeEntry({"id":"player-2","label":"Ponyta","source":"box","combatant":{"name":"Ponyta","species":"Ponyta","level":21,"ability":"Flame Body","item":"Oran Berry","nature":"Naive","types":["Fire"],"ivs":{"hp":3,"atk":2,"def":11,"spa":26,"spd":13,"spe":23},"moves":["Stomp","Flame Wheel","Tail Whip","Bounce"]},"moves":[{"name":"Stomp","hits":1},{"name":"Flame Wheel","hits":1},{"name":"Tail Whip","hits":1},{"name":"Bounce","hits":1}]}),
    makeEntry({"id":"player-3","label":"Surskit","source":"box","combatant":{"name":"Surskit","species":"Surskit","level":21,"ability":"Swift Swim","item":"Oran Berry","nature":"Naive","types":["Bug","Water"],"ivs":{"hp":1,"atk":7,"def":9,"spa":19,"spd":16,"spe":10},"moves":["Bubble","Quick Attack","Struggle Bug","Bubble Beam"]},"moves":[{"name":"Bubble","hits":1},{"name":"Quick Attack","hits":1},{"name":"Struggle Bug","hits":1},{"name":"Bubble Beam","hits":1}]}),
    makeEntry({"id":"player-4","label":"Paras","source":"box","combatant":{"name":"Paras","species":"Paras","level":21,"ability":"Effect Spore","item":"Oran Berry","nature":"Jolly","types":["Bug","Grass"],"ivs":{"hp":0,"atk":19,"def":26,"spa":17,"spd":24,"spe":30},"moves":["Mega Drain","Spore","Poison Powder","Bug Bite"]},"moves":[{"name":"Mega Drain","hits":1},{"name":"Spore","hits":1},{"name":"Poison Powder","hits":1},{"name":"Bug Bite","hits":1}]}),
    makeEntry({"id":"player-5","label":"Pancham","source":"box","combatant":{"name":"Pancham","species":"Pancham","level":21,"ability":"Iron Fist","item":"Pecha Berry","nature":"Sassy","types":["Fighting"],"ivs":{"hp":7,"atk":10,"def":24,"spa":9,"spd":13,"spe":3},"moves":["Karate Chop","Leer","Covet","Feint Attack"]},"moves":[{"name":"Karate Chop","hits":1},{"name":"Leer","hits":1},{"name":"Covet","hits":1},{"name":"Feint Attack","hits":1}]}),
    makeEntry({"id":"player-6","label":"Carvanha","source":"box","combatant":{"name":"Carvanha","species":"Carvanha","level":21,"ability":"Rough Skin","nature":"Gentle","types":["Water","Dark"],"ivs":{"hp":3,"atk":3,"def":2,"spa":0,"spd":8,"spe":6},"moves":["Poison Fang","Bite","Water Pulse","Aqua Jet"]},"moves":[{"name":"Poison Fang","hits":1},{"name":"Bite","hits":1},{"name":"Water Pulse","hits":1},{"name":"Aqua Jet","hits":1}]}),
    makeEntry({"id":"player-7","label":"Chewtle","source":"party","combatant":{"name":"Chewtle","species":"Chewtle","level":21,"ability":"Strong Jaw","nature":"Lax","types":["Water"],"ivs":{"hp":31,"atk":1,"def":31,"spa":2,"spd":30,"spe":4},"moves":["Headbutt","Water Pulse","Bite","Ice Fang"]},"moves":[{"name":"Headbutt","hits":1},{"name":"Water Pulse","hits":1},{"name":"Bite","hits":1},{"name":"Ice Fang","hits":1}]}),
    makeEntry({"id":"player-8","label":"Cufant","source":"party","combatant":{"name":"Cufant","species":"Cufant","level":21,"ability":"Heavy Metal","item":"Soft Sand","nature":"Sassy","types":["Steel"],"ivs":{"hp":28,"atk":31,"def":31,"spa":18,"spd":18,"spe":1},"moves":["Bulldoze","Growl","Rock Throw","Rock Smash"]},"moves":[{"name":"Bulldoze","hits":1},{"name":"Growl","hits":1},{"name":"Rock Throw","hits":1},{"name":"Rock Smash","hits":1}]}),
    makeEntry({"id":"player-9","label":"Clauncher","source":"box","combatant":{"name":"Clauncher","species":"Clauncher","level":21,"ability":"Mega Launcher","nature":"Careful","types":["Water"],"ivs":{"hp":0,"atk":13,"def":3,"spa":23,"spd":20,"spe":5},"moves":["Aurora Beam","Aqua Jet","Bubble Beam","Bounce"]},"moves":[{"name":"Aurora Beam","hits":1},{"name":"Aqua Jet","hits":1},{"name":"Bubble Beam","hits":1},{"name":"Bounce","hits":1}]}),
    makeEntry({"id":"player-10","label":"Monferno","source":"box","combatant":{"name":"Monferno","species":"Monferno","level":21,"ability":"Vital Spirit","nature":"Quiet","types":["Fire","Fighting"],"ivs":{"hp":18,"atk":31,"def":31,"spa":31,"spd":5,"spe":28},"moves":["Fire Spin","Low Sweep","Flame Wheel","Mach Punch"]},"moves":[{"name":"Fire Spin","hits":1},{"name":"Low Sweep","hits":1},{"name":"Flame Wheel","hits":1},{"name":"Mach Punch","hits":1}]}),
    makeEntry({"id":"player-11","label":"Steenee","source":"box","combatant":{"name":"Steenee","species":"Steenee","level":21,"ability":"Oblivious","item":"Oran Berry","nature":"Quiet","types":["Grass"],"ivs":{"hp":9,"atk":23,"def":0,"spa":24,"spd":4,"spe":10},"moves":["Magical Leaf","Play Nice","Rapid Spin","Razor Leaf"]},"moves":[{"name":"Magical Leaf","hits":1},{"name":"Play Nice","hits":1},{"name":"Rapid Spin","hits":1},{"name":"Razor Leaf","hits":1}]}),
  ],
  // prettier-ignore
  defenderRoster: [
    makeEntry({"id":"opponent-0","label":"Bibarel","source":"Camper Gavi","combatant":{"name":"Bibarel","species":"Bibarel","level":16,"ability":"Unaware","item":"Lum Berry","nature":"Jolly","types":["Normal","Water"],"moves":["Headbutt","Aqua Jet","Pluck","Super Fang"]},"moves":[{"name":"Headbutt","hits":1},{"name":"Aqua Jet","hits":1},{"name":"Pluck","hits":1},{"name":"Super Fang","hits":1}]}),
    makeEntry({"id":"opponent-1","label":"Ponyta · Camper Gavi","source":"Camper Gavi","combatant":{"name":"Ponyta","species":"Ponyta","level":17,"ability":"Flame Body","item":"Sitrus Berry","nature":"Jolly","types":["Fire"],"moves":["Flame Wheel","Play Rough","Double Kick"]},"moves":[{"name":"Flame Wheel","hits":1},{"name":"Play Rough","hits":1},{"name":"Double Kick","hits":2}]}),
    makeEntry({"id":"opponent-2","label":"Eelektrik · Camper Gavi","source":"Camper Gavi","combatant":{"name":"Eelektrik","species":"Eelektrik","level":17,"ability":"Levitate","item":"Sitrus Berry","nature":"Timid","moves":["Shock Wave","Mega Drain","Super Fang","Toxic"]},"moves":[{"name":"Shock Wave","hits":1},{"name":"Mega Drain","hits":1},{"name":"Super Fang","hits":1},{"name":"Toxic","hits":1}]}),
    makeEntry({"id":"opponent-3","label":"Sunflora · Camper Gavi","source":"Camper Gavi","combatant":{"name":"Sunflora","species":"Sunflora","level":16,"ability":"Chlorophyll","item":"Lum Berry","nature":"Bold","types":["Grass"],"moves":["Energy Ball","Sludge Bomb","Leech Seed","Grass Whistle"]},"moves":[{"name":"Energy Ball","hits":1},{"name":"Sludge Bomb","hits":1},{"name":"Leech Seed","hits":1},{"name":"Grass Whistle","hits":1}]}),
    makeEntry({"id":"opponent-4","label":"Dustox · Camper Gavi","source":"Camper Gavi","combatant":{"name":"Dustox","species":"Dustox","level":17,"ability":"Shield Dust","item":"Black Sludge","nature":"Bold","types":["Bug","Poison"],"moves":["Venoshock","Infestation","Roost","Toxic"]},"moves":[{"name":"Venoshock","hits":1},{"name":"Infestation","hits":1},{"name":"Roost","hits":1},{"name":"Toxic","hits":1}]}),
  ],
  attackerRosterId: 'player-0',
  defenderRosterId: 'opponent-0',
  useRunAndBunAi: true,
  lockStartingAttacker: false,
  safety: 'no-death',
  availableItems: [
    { name: 'Never-Melt Ice', quantity: 1 },
    { name: 'Silk Scarf', quantity: 1 },
    { name: 'Black Glasses', quantity: 1 },
    { name: 'Soft Sand', quantity: 1 },
    { name: 'Cheri Berry', quantity: 50 },
    { name: 'Chesto Berry', quantity: 9 },
    { name: 'Pecha Berry', quantity: 52 },
    { name: 'Oran Berry', quantity: 69 },
  ],
  beamWidth: 10,
};
