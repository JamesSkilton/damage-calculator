import { randomUUID } from 'node:crypto';
import express, {
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import { hashCode } from '../../shared/codes';
import { getOrm, isUniqueViolation, type Db } from '../../database/db';
import type { GameRow, RunRow } from '../../database/entities';
import { gameRepository } from '../../database/repositories/gameRepository';
import { libraryRepository } from '../../database/repositories/libraryRepository';
import { runRepository } from '../../database/repositories/runRepository';
import {
  MAX_GAMES,
  MAX_RUNS,
  encountersForGame,
  summarizeEncounters,
  validateBox,
  validateAiProfile,
  validateEncounters,
  validateGeneration,
  validateInventory,
  validatePartyIds,
  validateRoutes,
  validateTitle,
  type NuzlockeGame,
  type AiProfile,
  type NuzlockeOverview,
  type NuzlockeRun,
  type NuzlockeRunSummary,
  type RunBoxSet,
  type RunEncounter,
  type RunInventoryItem,
} from '../../../src/nuzlocke/types';

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface RunData {
  encounters: RunEncounter[];
  box: RunBoxSet[];
  partyIds: string[];
  inventory?: RunInventoryItem[];
  aiProfile?: AiProfile;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const asyncHandler =
  (handler: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch(next);
  };

const guid = (value: string, what: string): string => {
  if (!GUID.test(value)) throw new HttpError(404, `${what} not found.`);
  return value;
};

const toGame = (row: GameRow): NuzlockeGame => ({
  id: row.id.toLowerCase(),
  name: row.name,
  generation: row.generation,
  routes: JSON.parse(row.routes_json) as NuzlockeGame['routes'],
});

const toRun = (row: RunRow): NuzlockeRun => {
  const data = JSON.parse(row.data_json) as RunData;
  return {
    id: row.id.toLowerCase(),
    title: row.title,
    gameId: row.game_id?.toLowerCase(),
    gameName: row.game_name,
    generation: row.generation,
    encounters: data.encounters,
    box: data.box,
    partyIds: data.partyIds,
    inventory: data.inventory ?? [],
    aiProfile: data.aiProfile,
    revision: row.revision,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
};

const toSummary = (row: RunRow): NuzlockeRunSummary => {
  const run = toRun(row);
  return {
    id: run.id,
    title: run.title,
    gameName: run.gameName,
    generation: run.generation,
    encounterCount: run.encounters.length,
    updatedAt: run.updatedAt,
    ...summarizeEncounters(run.encounters),
  };
};

// Nuzlocke data hangs off a preset library, so the library's read/owner codes are the access model.
export function createNuzlockeRouter(db: Db) {
  const router = express.Router();
  const games = async () => gameRepository(await getOrm(db));

  const find = async (code: string) => {
    const hash = hashCode(code);
    const library = await libraryRepository(
      (await getOrm(db)).manager,
    ).findByCodeHash(hash);
    if (!library) throw new HttpError(404, 'Library not found.');
    return {
      libraryId: library.id,
      isOwner: library.owner_code_hash.toLowerCase() === hash.toLowerCase(),
    };
  };

  const owner = async (code: string): Promise<string> => {
    const found = await find(code);
    if (!found.isOwner)
      throw new HttpError(403, 'Invalid or insufficient code.');
    return found.libraryId;
  };

  const problems = (messages: string[]): never => {
    throw new HttpError(422, messages.join(' '));
  };

  const readGameInput = (body: Record<string, unknown> | undefined) => {
    const { title, message } = validateTitle(body?.name);
    if (!title) return problems([message ?? 'Invalid name.']);
    const generation = validateGeneration(body?.generation);
    if (!generation)
      return problems(['generation must be an integer from 1 to 9.']);
    const { routes, messages } = validateRoutes(body?.routes ?? []);
    if (!routes) return problems(messages);
    return {
      name: title as string,
      generation,
      routes: routes as NuzlockeGame['routes'],
    };
  };

  const getGame = async (libraryId: string, id: string) =>
    (await games()).find(libraryId, id);

  router.get(
    '/:code',
    asyncHandler(async (req, res) => {
      const found = await find(req.params.code as string);
      const gameRows = await (await games()).list(found.libraryId);
      const runs = await runRepository((await getOrm(db)).manager).list(
        found.libraryId,
      );
      const overview: NuzlockeOverview = {
        role: found.isOwner ? 'owner' : 'reader',
        games: gameRows.map(toGame),
        runs: runs.map(toSummary),
      };
      res.json(overview);
    }),
  );

  router.post(
    '/:ownerCode/games',
    asyncHandler(async (req, res) => {
      const libraryId = await owner(req.params.ownerCode as string);
      const input = readGameInput(req.body);
      const count = await (await games()).count(libraryId);
      if (count >= MAX_GAMES)
        throw new HttpError(409, `A library is limited to ${MAX_GAMES} games.`);
      const id = randomUUID();
      try {
        await (
          await games()
        ).create(
          libraryId,
          id,
          input.name,
          input.generation,
          JSON.stringify(input.routes),
        );
      } catch (error) {
        if (isUniqueViolation(error))
          throw new HttpError(
            409,
            `A game named "${input.name}" already exists.`,
          );
        throw error;
      }
      res.status(201).json({ game: toGame((await getGame(libraryId, id))!) });
    }),
  );

  router.put(
    '/:ownerCode/games/:gameId',
    asyncHandler(async (req, res) => {
      const libraryId = await owner(req.params.ownerCode as string);
      const id = guid(req.params.gameId as string, 'Game');
      const input = readGameInput(req.body);
      try {
        const updated = await (
          await games()
        ).update(
          libraryId,
          id,
          input.name,
          input.generation,
          JSON.stringify(input.routes),
        );
        if (!updated.affected) throw new HttpError(404, 'Game not found.');
      } catch (error) {
        if (isUniqueViolation(error))
          throw new HttpError(
            409,
            `A game named "${input.name}" already exists.`,
          );
        throw error;
      }
      res.json({ game: toGame((await getGame(libraryId, id))!) });
    }),
  );

  // Runs keep their own copy of the routes, so deleting a game never alters existing runs.
  router.delete(
    '/:ownerCode/games/:gameId',
    asyncHandler(async (req, res) => {
      const libraryId = await owner(req.params.ownerCode as string);
      const id = guid(req.params.gameId as string, 'Game');
      if (!(await (await games()).remove(libraryId, id)))
        throw new HttpError(404, 'Game not found.');
      res.status(204).end();
    }),
  );

  router.post(
    '/:ownerCode/runs',
    asyncHandler(async (req, res) => {
      const libraryId = await owner(req.params.ownerCode as string);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const { title, message } = validateTitle(body.title);
      if (!title) return problems([message ?? 'Invalid title.']);

      let game: NuzlockeGame | undefined;
      if (body.gameId !== undefined && body.gameId !== null) {
        if (typeof body.gameId !== 'string' || !GUID.test(body.gameId))
          throw new HttpError(404, 'Game not found.');
        const row = await getGame(libraryId, body.gameId);
        if (!row) throw new HttpError(404, 'Game not found.');
        game = toGame(row);
      }
      const gameName = game?.name ?? validateTitle(body.gameName).title;
      if (!gameName) return problems(['Choose a game or enter a game name.']);
      const generation =
        game?.generation ?? validateGeneration(body.generation);
      if (!generation)
        return problems(['generation must be an integer from 1 to 9.']);

      const runs = runRepository((await getOrm(db)).manager);
      const count = await runs.count(libraryId);
      if (count >= MAX_RUNS)
        throw new HttpError(409, `A library is limited to ${MAX_RUNS} runs.`);

      const id = randomUUID();
      const data: RunData = {
        encounters: game ? encountersForGame(game) : [],
        box: [],
        partyIds: [],
        inventory: [],
      };
      await runs.create({
        id,
        library_id: libraryId,
        game_id: game?.id ?? null,
        game_name: gameName,
        title,
        generation,
        data_json: JSON.stringify(data),
      });
      res.status(201).json({ run: toRun((await runs.find(libraryId, id))!) });
    }),
  );

  router.get(
    '/:code/runs/:runId',
    asyncHandler(async (req, res) => {
      const found = await find(req.params.code as string);
      const id = guid(req.params.runId as string, 'Run');
      const row = await runRepository((await getOrm(db)).manager).find(
        found.libraryId,
        id,
      );
      if (!row) throw new HttpError(404, 'Run not found.');
      res.json({ run: toRun(row) });
    }),
  );

  // Partial update: only supplied fields change, guarded by the run's revision.
  router.patch(
    '/:ownerCode/runs/:runId',
    asyncHandler(async (req, res) => {
      const libraryId = await owner(req.params.ownerCode as string);
      const id = guid(req.params.runId as string, 'Run');
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (
        typeof body.revision !== 'number' ||
        !Number.isInteger(body.revision)
      ) {
        throw new HttpError(400, 'revision is required.');
      }

      let title: string | undefined;
      if (body.title !== undefined) {
        const checked = validateTitle(body.title);
        if (!checked.title)
          return problems([checked.message ?? 'Invalid title.']);
        title = checked.title;
      }
      const encounters =
        body.encounters === undefined
          ? undefined
          : validateEncounters(body.encounters);
      if (encounters && !encounters.encounters)
        return problems(encounters.messages);
      const box = body.box === undefined ? undefined : validateBox(body.box);
      if (box && !box.box) return problems(box.messages);
      const party =
        body.partyIds === undefined
          ? undefined
          : validatePartyIds(body.partyIds);
      if (party && !party.partyIds) return problems(party.messages);
      const inventory =
        body.inventory === undefined
          ? undefined
          : validateInventory(body.inventory);
      if (inventory && !inventory.inventory)
        return problems(inventory.messages);
      const ai =
        body.aiProfile === undefined
          ? undefined
          : validateAiProfile(body.aiProfile);
      if (ai && ai.aiProfile === undefined) return problems(ai.messages);

      const run = await (
        await getOrm(db)
      ).transaction(async (manager) => {
        const runs = runRepository(manager);
        const row = await runs.lock(libraryId, id);
        if (!row) throw new HttpError(404, 'Run not found.');
        if (row.revision !== body.revision)
          throw new HttpError(409, 'Stale revision.');
        const data = JSON.parse(row.data_json) as RunData;
        const next: RunData = {
          encounters: encounters?.encounters ?? data.encounters,
          box: box?.box ?? data.box,
          partyIds: party?.partyIds ?? data.partyIds,
          inventory: inventory?.inventory ?? data.inventory ?? [],
          aiProfile:
            ai === undefined ? data.aiProfile : (ai.aiProfile ?? undefined),
        };
        await runs.update(id, title ?? row.title, JSON.stringify(next));
        return (await runs.find(libraryId, id))!;
      });
      res.json({ run: toRun(run) });
    }),
  );

  router.delete(
    '/:ownerCode/runs/:runId',
    asyncHandler(async (req, res) => {
      const libraryId = await owner(req.params.ownerCode as string);
      const id = guid(req.params.runId as string, 'Run');
      const removed = await runRepository((await getOrm(db)).manager).remove(
        libraryId,
        id,
      );
      if (!removed.affected) throw new HttpError(404, 'Run not found.');
      res.status(204).end();
    }),
  );

  router.use(
    (error: unknown, _req: Request, res: Response, next: NextFunction) => {
      if (error instanceof HttpError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      next(error);
    },
  );

  return router;
}
