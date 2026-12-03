import { buildBattleCalcBreakdowns } from '../battleCalc';

const DAMAGE_BREAKDOWN_CACHE_SIZE = 512;

const damageBreakdownCache = new Map<
  string,
  ReturnType<typeof buildBattleCalcBreakdowns>
>();

export function cachedBattleCalcBreakdowns(
  input: Parameters<typeof buildBattleCalcBreakdowns>[0],
): ReturnType<typeof buildBattleCalcBreakdowns> {
  const key = JSON.stringify(input);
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
