import type { BattleStatBoosts } from 'domain/shared';

export const partialTrappingMoves = new Set([
  'Bind',
  'Clamp',
  'Fire Spin',
  'Infestation',
  'Magma Storm',
  'Sand Tomb',
  'Snap Trap',
  'Thunder Cage',
  'Whirlpool',
  'Wrap',
]);

export const guaranteedMoveStatDrops: Readonly<
  Record<string, { generation: number; stat: keyof BattleStatBoosts }>
> = {
  'Icy Wind': { generation: 2, stat: 'spe' },
  'Rock Tomb': { generation: 3, stat: 'spe' },
  'Mud Shot': { generation: 3, stat: 'spe' },
  'Low Sweep': { generation: 5, stat: 'spe' },
  Bulldoze: { generation: 5, stat: 'spe' },
  Electroweb: { generation: 5, stat: 'spe' },
  Snarl: { generation: 5, stat: 'spa' },
  'Mystical Fire': { generation: 6, stat: 'spa' },
  Lunge: { generation: 7, stat: 'atk' },
  'Trop Kick': { generation: 7, stat: 'atk' },
  'Fire Lash': { generation: 7, stat: 'def' },
  'Thunderous Kick': { generation: 8, stat: 'def' },
  'Breaking Swipe': { generation: 8, stat: 'atk' },
  'Grav Apple': { generation: 8, stat: 'def' },
  'Apple Acid': { generation: 8, stat: 'spd' },
  'Spirit Break': { generation: 8, stat: 'spa' },
  'Skitter Smack': { generation: 8, stat: 'spa' },
  'Chilling Water': { generation: 9, stat: 'atk' },
  Pounce: { generation: 9, stat: 'spe' },
};
