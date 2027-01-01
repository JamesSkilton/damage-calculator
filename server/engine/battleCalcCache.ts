import { buildBattleCalcBreakdowns } from './battleCalc';

const DAMAGE_BREAKDOWN_CACHE_SIZE = 4096;
const MAX_INTERNED_PARTS = 50000;

type BreakdownInput = Parameters<typeof buildBattleCalcBreakdowns>[0];
type Breakdowns = ReturnType<typeof buildBattleCalcBreakdowns>;

const damageBreakdownCache = new Map<string, Breakdowns>();

// Each combatant, field and move is serialized once and replaced by a short id, so a
// cache key is a handful of ids instead of the full serialized input. Ids are never
// reused, so stale ids can only cause a miss, never a wrong hit.
const partIds = new Map<string, number>();
const objectIds = new WeakMap<object, number>();
let nextPartId = 0;

function partId(part: object | undefined): number | string {
  if (!part) return '';
  const known = objectIds.get(part);
  if (known !== undefined) return known;
  const serialized = JSON.stringify(part);
  let id = partIds.get(serialized);
  if (id === undefined) {
    if (partIds.size >= MAX_INTERNED_PARTS) partIds.clear();
    id = nextPartId++;
    partIds.set(serialized, id);
  }
  objectIds.set(part, id);
  return id;
}

function breakdownKey(input: BreakdownInput): string {
  return [
    input.generation,
    partId(input.attacker),
    partId(input.defender),
    partId(input.field),
    input.moves.map(partId).join(','),
    input.skipIntimidate ? 1 : 0,
    input.attackerTypes?.join('/') ?? '',
    input.defenderTypes?.join('/') ?? '',
  ].join('|');
}

// Results are treated as read-only by callers, so identical inputs share one calculation.
export function cachedBattleCalcBreakdowns(input: BreakdownInput): Breakdowns {
  const key = breakdownKey(input);
  const cached = damageBreakdownCache.get(key);
  if (cached) {
    damageBreakdownCache.delete(key);
    damageBreakdownCache.set(key, cached);
    return cached;
  }
  const result = buildBattleCalcBreakdowns(input);
  if (damageBreakdownCache.size >= DAMAGE_BREAKDOWN_CACHE_SIZE) {
    const oldest = damageBreakdownCache.keys().next().value;
    if (oldest !== undefined) damageBreakdownCache.delete(oldest);
  }
  damageBreakdownCache.set(key, result);
  return result;
}
