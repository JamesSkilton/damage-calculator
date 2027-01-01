import type { AutoPlanResult, FullAutoPlanInput } from 'engine/autoPlan/autoPlan.types';

export async function buildFullAutoPlanHttp(
  baseUrl: string,
  input: FullAutoPlanInput,
  signal?: AbortSignal,
): Promise<AutoPlanResult> {
  const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/auto-plans`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ input }),
    signal,
  });
  const body = (await response.json().catch(() => ({}))) as {
    plan?: AutoPlanResult;
    error?: string;
  };
  if (!response.ok || !body.plan) {
    throw new Error(body.error || `Server planning failed (${response.status}).`);
  }
  return body.plan;
}
