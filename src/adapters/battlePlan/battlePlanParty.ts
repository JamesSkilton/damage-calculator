import type {
  BattlePlanInput,
  BattlePlanPartyState,
  BattlePlanRosterEntry,
} from 'domain/battlePlan';
import { calculateEndOfTurnResidual } from 'calc-runtime';
import { createHpRange } from './battlePlanShared';

export function healBattlePlanParty(
  generation: BattlePlanInput['generation'],
  field: BattlePlanInput['field'],
  roster: readonly BattlePlanRosterEntry[],
  partyState: BattlePlanPartyState,
): BattlePlanPartyState {
  return Object.fromEntries(
    roster.map((entry) => {
      const state = partyState[entry.id];
      if (!state) throw new Error(`Missing party state for ${entry.label}.`);
      const maxHp =
        state.maxHp ??
        calculateEndOfTurnResidual({
          generation,
          field,
          combatant: entry.combatant,
          toxicCounter: 0,
        }).maxHp;
      const fainted = state.maxHp !== undefined && state.hp.max === 0;
      const maybeFainted =
        state.maxHp !== undefined && state.hp.min === 0 && state.hp.max > 0;
      return [
        entry.id,
        {
          hp: fainted
            ? createHpRange(0, 0)
            : createHpRange(maybeFainted ? 0 : maxHp, maxHp),
          maxHp,
          status: undefined,
          item: entry.combatant.item,
          itemState: 'held' as const,
        },
      ];
    }),
  );
}
