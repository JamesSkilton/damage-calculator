import { randomUUID } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { EntityManager } from 'typeorm';
import { getOrm, isUniqueViolation, type Db } from './database/db';
import type { PresetLibrary, UserPreset } from './database/entities';
import { libraryRepository } from './database/repositories/libraryRepository';
import { presetRepository } from './database/repositories/presetRepository';
import { generateCode, hashCode } from './shared/codes';
import { corsMiddleware, rateLimit } from './shared/middleware';
import { createNuzlockeRouter } from './features/nuzlocke/nuzlocke';
import { createAutoPlanRouter } from './features/auto-plan/router';
import {
  MAX_BATCH_PRESETS,
  MAX_LIBRARY_PRESETS,
  MAX_NAME_LENGTH,
  MAX_PRESET_INDEX,
  validatePreset,
  validateBaseStatEntries,
  validateMovePowerEntries,
  type StoredPreset,
} from './shared/validation';

export interface AppOptions {
  allowedOrigins?: string[];
  rateLimitPerMinute?: number;
  trustProxy?: boolean;
}

type LibraryRow = PresetLibrary & { preset_count: number };

interface Problem {
  index: number;
  message: string;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const PROTECTED_FIELDS = ['id', 'libraryId', 'createdAt', 'updatedAt', 'remote'];
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const asyncHandler =
  (handler: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch(next);
  };

export function createApp(db: Db, options: AppOptions = {}) {
  const app = express();
  if (options.trustProxy) app.set('trust proxy', true);
  app.disable('x-powered-by');
  app.use(corsMiddleware(options.allowedOrigins ?? []));
  app.use(rateLimit(options.rateLimitPerMinute ?? 120, 60_000));
  app.use(express.json({ limit: '2mb' }));

  const toLibrary = (row: LibraryRow) => ({
    id: row.id.toLowerCase(),
    name: row.name,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    revision: row.revision,
    presetCount: row.preset_count,
  });

  const toBaseStats = (row: LibraryRow) =>
    row.base_stats_json ? (JSON.parse(row.base_stats_json) as unknown[]) : [];

  const toPreset = (row: UserPreset) => ({
    ...(JSON.parse(row.payload_json) as StoredPreset),
    id: row.id.toLowerCase(),
    libraryId: row.library_id.toLowerCase(),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  });

  const getLibrary = async (manager: EntityManager, id: string): Promise<LibraryRow> =>
    (await libraryRepository(manager).find(id))!;

  const findByCode = async (code: string) => {
    const hash = hashCode(code);
    return libraryRepository((await getOrm(db)).manager).findWithCountByCodeHash(hash);
  };

  const ownerLibrary = async (code: string): Promise<LibraryRow> => {
    const found = await findByCode(code);
    if (!found) throw new HttpError(404, 'Invalid or insufficient code.');
    if (!found.isOwner) throw new HttpError(403, 'Invalid or insufficient code.');
    return found.row;
  };

  const readRevision = (value: unknown): number => {
    const revision = typeof value === 'string' ? Number(value) : value;
    if (typeof revision !== 'number' || !Number.isInteger(revision)) {
      throw new HttpError(400, 'revision is required.');
    }
    return revision;
  };

  const presetIdParam = (value: string): string => {
    if (!GUID.test(value)) throw new HttpError(404, 'Preset not found.');
    return value;
  };

  // Serializes writers per library and verifies the caller's revision.
  const lockAndCheck = async (manager: EntityManager, libraryId: string, revision: number) => {
    const row = await libraryRepository(manager).lock(libraryId);
    if (row?.revision !== revision) throw new HttpError(409, 'Stale revision.');
  };

  const bump = (manager: EntityManager, libraryId: string) =>
    libraryRepository(manager).bump(libraryId);

  const router = express.Router();

  router.post(
    '/',
    asyncHandler(async (req, res) => {
      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      if (!name || name.length > MAX_NAME_LENGTH) {
        throw new HttpError(400, `name is required (max ${MAX_NAME_LENGTH} characters).`);
      }
      const readCode = generateCode('reader');
      const ownerCode = generateCode('owner');
      const id = randomUUID();
      const manager = (await getOrm(db)).manager;
      await libraryRepository(manager).create(id, name, hashCode(readCode), hashCode(ownerCode));
      res.status(201).json({ library: toLibrary(await getLibrary(manager, id)), readCode, ownerCode });
    }),
  );

  router.get(
    '/:code',
    asyncHandler(async (req, res) => {
      const found = await findByCode(req.params.code as string);
      if (!found) throw new HttpError(404, 'Library not found.');
      const rows = await presetRepository((await getOrm(db)).manager).list(found.row.id);
      res.json({
        role: found.isOwner ? 'owner' : 'reader',
        library: toLibrary(found.row),
        presets: rows.map(toPreset),
        baseStats: toBaseStats(found.row),
        movePowers: found.row.move_powers_json ? JSON.parse(found.row.move_powers_json) : [],
      });
    }),
  );

  // Partial success: valid presets are stored, invalid or duplicate ones are reported per index.
  router.post(
    '/:ownerCode/presets',
    asyncHandler(async (req, res) => {
      const library = await ownerLibrary(req.params.ownerCode as string);
      const body = req.body ?? {};
      const key = typeof body.idempotencyKey === 'string' ? body.idempotencyKey.slice(0, 128) : undefined;
      const revision = readRevision(body.revision);
      if (!Array.isArray(body.presets) || body.presets.length === 0) {
        throw new HttpError(400, 'presets must be a non-empty array.');
      }
      if (body.presets.length > MAX_BATCH_PRESETS) {
        throw new HttpError(413, `At most ${MAX_BATCH_PRESETS} presets per batch.`);
      }
      const inputs = body.presets as unknown[];

      const result = await (await getOrm(db)).transaction(async (tx) => {
        const libraries = libraryRepository(tx);
        const presets = presetRepository(tx);
        if (key) {
          await libraries.lock(library.id);
          const stored = await libraries.findIdempotencyKey(library.id, key);
          if (stored) return JSON.parse(stored.response_json);
        }
        await lockAndCheck(tx, library.id, revision);

        let total = await presets.count(library.id);
        const createdIds: string[] = [];
        const duplicates: Problem[] = [];
        const errors: Problem[] = [];

        for (const [index, input] of inputs.entries()) {
          const { preset, messages } = validatePreset(input);
          if (!preset) {
            errors.push({ index, message: messages.join(' ') });
            continue;
          }
          if (total >= MAX_LIBRARY_PRESETS) {
            errors.push({ index, message: `Library is limited to ${MAX_LIBRARY_PRESETS} presets.` });
            continue;
          }
          const id = randomUUID();
          if (await presets.findIdentity(library.id, preset)) {
            duplicates.push({ index, message: `${preset.species} / ${preset.buildName} already exists.` });
            continue;
          }
          await presets.create(library.id, id, preset);
          total += 1;
          createdIds.push(id);
        }

        if (createdIds.length > 0) await bump(tx, library.id);
        const created: ReturnType<typeof toPreset>[] = [];
        for (const id of createdIds) {
          created.push(toPreset((await presets.find(library.id, id))!));
        }
        const response = { library: toLibrary(await getLibrary(tx, library.id)), created, duplicates, errors };
        if (key) {
          await libraries.saveIdempotencyKey(library.id, key, JSON.stringify(response));
        }
        return response;
      });

      res.json(result);
    }),
  );

  router.patch(
    '/:ownerCode/presets/:presetId',
    asyncHandler(async (req, res) => {
      const library = await ownerLibrary(req.params.ownerCode as string);
      const presetId = presetIdParam(req.params.presetId as string);
      const revision = readRevision(req.body?.revision);
      const changes = req.body?.changes;
      if (typeof changes !== 'object' || changes === null || Array.isArray(changes)) {
        throw new HttpError(400, 'changes must be an object.');
      }

      const result = await (await getOrm(db)).transaction(async (tx) => {
        await lockAndCheck(tx, library.id, revision);
        const presets = presetRepository(tx);
        const row = await presets.find(library.id, presetId);
        if (!row) throw new HttpError(404, 'Preset not found.');
        const merged: Record<string, unknown> = {
          ...JSON.parse(row.payload_json),
          ...(changes as Record<string, unknown>),
        };
        for (const field of PROTECTED_FIELDS) delete merged[field];
        const { preset, messages } = validatePreset(merged);
        if (!preset) throw new HttpError(422, messages.join(' '));
        try {
          await presets.update(presetId, preset);
        } catch (error) {
          if (!isUniqueViolation(error)) throw error;
          throw new HttpError(422, `${preset.species} / ${preset.buildName} already exists.`);
        }
        await bump(tx, library.id);
        const updated = await presets.find(library.id, presetId);
        return {
          library: toLibrary(await getLibrary(tx, library.id)),
          preset: toPreset(updated!),
        };
      });

      res.json(result);
    }),
  );

  // Rewrites fight order for many presets at once so a move costs one revision, not one per preset.
  router.post(
    '/:ownerCode/reorder',
    asyncHandler(async (req, res) => {
      const library = await ownerLibrary(req.params.ownerCode as string);
      const revision = readRevision(req.body?.revision);
      const order: unknown = req.body?.order;
      if (!Array.isArray(order) || order.length === 0 || order.length > MAX_LIBRARY_PRESETS) {
        throw new HttpError(400, `order must be an array of 1-${MAX_LIBRARY_PRESETS} entries.`);
      }
      const seen = new Set<string>();
      const entries = order.map((entry: unknown) => {
        const { id, index } = (entry ?? {}) as { id?: unknown; index?: unknown };
        if (
          typeof id !== 'string' ||
          !GUID.test(id) ||
          typeof index !== 'number' ||
          !Number.isInteger(index) ||
          index < 0 ||
          index > MAX_PRESET_INDEX
        ) {
          throw new HttpError(400, 'Each order entry needs a preset id and an integer index.');
        }
        if (seen.has(id.toLowerCase())) throw new HttpError(400, 'Duplicate preset id in order.');
        seen.add(id.toLowerCase());
        return { id, index };
      });

      const result = await (await getOrm(db)).transaction(async (tx) => {
        await lockAndCheck(tx, library.id, revision);
        const presetStore = presetRepository(tx);
        const updatedIds: string[] = [];
        for (const { id, index } of entries) {
          const row = await presetStore.find(library.id, id);
          if (!row) throw new HttpError(404, 'Preset not found.');
          const payload = { ...JSON.parse(row.payload_json), index };
          await presetStore.updatePayload(id, JSON.stringify(payload));
          updatedIds.push(id);
        }
        await bump(tx, library.id);
        const presets: ReturnType<typeof toPreset>[] = [];
        for (const id of updatedIds) {
          presets.push(toPreset((await presetStore.find(library.id, id))!));
        }
        return { library: toLibrary(await getLibrary(tx, library.id)), presets };
      });

      res.json(result);
    }),
  );

  router.delete(
    '/:ownerCode/presets/:presetId',
    asyncHandler(async (req, res) => {
      const library = await ownerLibrary(req.params.ownerCode as string);
      const presetId = presetIdParam(req.params.presetId as string);
      const revision = readRevision(req.query.revision);
      const result = await (await getOrm(db)).transaction(async (tx) => {
        await lockAndCheck(tx, library.id, revision);
        const removed = await presetRepository(tx).remove(library.id, presetId);
        if (!removed.affected) throw new HttpError(404, 'Preset not found.');
        await bump(tx, library.id);
        return { library: toLibrary(await getLibrary(tx, library.id)) };
      });
      res.json(result);
    }),
  );

  // Replaces the library's whole base stat override list in one revision bump.
  router.put(
    '/:ownerCode/base-stats',
    asyncHandler(async (req, res) => {
      const library = await ownerLibrary(req.params.ownerCode as string);
      const revision = readRevision(req.body?.revision);
      const { entries, messages } = validateBaseStatEntries(req.body?.baseStats);
      if (messages.length > 0) throw new HttpError(422, messages.join(' '));

      const result = await (await getOrm(db)).transaction(async (tx) => {
        await lockAndCheck(tx, library.id, revision);
        await libraryRepository(tx).setBaseStats(library.id, JSON.stringify(entries));
        await bump(tx, library.id);
        return { library: toLibrary(await getLibrary(tx, library.id)), baseStats: entries };
      });

      res.json(result);
    }),
  );

  router.put(
    '/:ownerCode/move-powers',
    asyncHandler(async (req, res) => {
      const library = await ownerLibrary(req.params.ownerCode as string);
      const revision = readRevision(req.body?.revision);
      const { entries, messages } = validateMovePowerEntries(req.body?.movePowers);
      if (messages.length > 0) throw new HttpError(422, messages.join(' '));
      const result = await (await getOrm(db)).transaction(async (tx) => {
        await lockAndCheck(tx, library.id, revision);
        await libraryRepository(tx).setMovePowers(library.id, JSON.stringify(entries));
        await bump(tx, library.id);
        return { library: toLibrary(await getLibrary(tx, library.id)), movePowers: entries };
      });
      res.json(result);
    }),
  );

  // Old read and owner codes stop working immediately.
  router.post(
    '/:ownerCode/rotate-codes',
    asyncHandler(async (req, res) => {
      const library = await ownerLibrary(req.params.ownerCode as string);
      const readCode = generateCode('reader');
      const ownerCode = generateCode('owner');
      await libraryRepository((await getOrm(db)).manager)
        .rotateCodes(library.id, hashCode(readCode), hashCode(ownerCode));
      res.json({ readCode, ownerCode });
    }),
  );

  app.use('/api/preset-libraries', router);
  app.use('/api/nuzlockes', createNuzlockeRouter(db));
  app.use('/api/auto-plans', createAutoPlanRouter());

  app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    void next;
    if (error instanceof HttpError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    const status = (error as { status?: number }).status;
    if (status === 400 || status === 413) {
      res.status(status).json({ error: 'Invalid request body.' });
      return;
    }
    console.error(error);
    res.status(500).json({ error: 'Internal server error.' });
  });

  return app;
}
