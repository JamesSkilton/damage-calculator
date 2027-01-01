import { randomUUID } from 'node:crypto';
import express, { type Request, type Response } from 'express';
import { setAutoPlanActionIdNamespace } from 'engine/autoPlan/autoPlanActions';
import { buildFullAutoPlanParallel } from 'engine/autoPlan';
import type { FullAutoPlanInput } from 'engine/autoPlan';
import { createServerAutoPlanTrialPool } from './pool';

function invalidPlanInput(input: unknown): input is FullAutoPlanInput {
  if (!input || typeof input !== 'object') return false;
  const candidate = input as Partial<FullAutoPlanInput>;
  return (
    Array.isArray(candidate.attackerRoster) &&
    Array.isArray(candidate.defenderRoster) &&
    typeof candidate.attackerRosterId === 'string' &&
    typeof candidate.defenderRosterId === 'string'
  );
}

export function createAutoPlanRouter(): express.Router {
  const router = express.Router();

  router.post(
    '/',
    async (req: Request, res: Response, next) => {
      if (!invalidPlanInput(req.body?.input)) {
        res.status(400).json({ error: 'input is required and must be a valid auto-plan request.' });
        return;
      }
      try {
        const input = req.body.input as FullAutoPlanInput;
        const runId = randomUUID();
        setAutoPlanActionIdNamespace(runId);
        const pool = createServerAutoPlanTrialPool(runId);
        const plan = await buildFullAutoPlanParallel(
          input,
          pool.runTrials,
        );
        res.json({ plan });
      } catch (error) {
        next(error);
      }
    },
  );

  return router;
}
