import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sql from 'mssql/msnodesqlv8';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from './app';
import { closeDatabase, createPool, DEFAULT_CONNECTION_STRING, getOrm, migrate, query, type Db } from './database/db';
import { LibraryEntity, RunEntity } from './database/entities';

const baseConnection = process.env.PRESET_TEST_CONNECTION ?? DEFAULT_CONNECTION_STRING;
const connectionFor = (database: string) => baseConnection.replace(/Database=[^;]*;?/i, '') + `Database=${database};`;
const testDatabase = `Pokemans_Test_${Date.now()}`;
const execFileAsync = promisify(execFile);

const open = (database: string) => createPool(connectionFor(database));

// These tests need SQL Server (LocalDB by default); they are skipped when it is unreachable.
let master: sql.ConnectionPool | undefined;
try {
  master = open('master');
  await master.connect();
} catch {
  master = undefined;
}

describe.skipIf(!master)('preset library API', () => {
  let db: Db;
  let server: Server;
  let base: string;

  beforeAll(async () => {
    await query(master!, `CREATE DATABASE [${testDatabase}]`);
    db = open(testDatabase);
    await db.connect();
    await migrate(db);
  });

  afterAll(async () => {
    if (db) await closeDatabase(db);
    await query(master!, `ALTER DATABASE [${testDatabase}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE`);
    await query(master!, `DROP DATABASE [${testDatabase}]`);
    await master!.close();
  });

  beforeEach(async () => {
    await query(db, 'DELETE FROM preset_libraries');
    const app = createApp(db, { allowedOrigins: ['http://app.test'] });
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/preset-libraries`;
  });

  afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));

  async function call(method: string, path: string, body?: unknown) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: response.status, body: (await response.json().catch(() => ({}))) as any };
  }

  const preset = (buildName: string, extra: object = {}) => ({
    generation: 9,
    species: 'Venusaur',
    buildName,
    level: 100,
    nature: 'Timid',
    evs: { spa: 252, spe: 252, hp: 4 },
    ivs: { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 },
    moves: ['Growth', 'Giga Drain'],
    sourceFormat: 'json',
    ...extra,
  });

  async function createLibrary() {
    const created = await call('POST', '', { name: 'Test' });
    expect(created.status).toBe(201);
    return created.body as { readCode: string; ownerCode: string; library: { revision: number } };
  }

  it('maps the existing database schema without proposing destructive changes', async () => {
    const source = await getOrm(db);
    const changes = await source.driver.createSchemaBuilder().log();
    expect(changes.upQueries.map((entry) => entry.query)).toEqual([]);
  });

  it('baselines an existing legacy database without changing its data', async () => {
    const library = await createLibrary();
    await query(db, 'DELETE FROM typeorm_migrations');
    await expect(execFileAsync(process.execPath, ['--import', 'tsx', 'server/scripts/generateMigration.ts', 'Probe', '--check'], {
      env: { ...process.env, PRESET_DB_CONNECTION: connectionFor(testDatabase) },
    })).rejects.toThrow(/TypeORM migrations are pending/);
    await migrate(db);
    await migrate(db);
    const cli = await execFileAsync(process.execPath, ['--import', 'tsx', 'server/scripts/runMigrations.ts'], {
      env: { ...process.env, PRESET_DB_CONNECTION: connectionFor(testDatabase) },
    });
    expect(cli.stdout).toContain('Database migrations are up to date.');
    expect((await call('GET', `/${library.ownerCode}`)).status).toBe(200);
    const recorded = await query<{ name: string }>(db, 'SELECT name FROM typeorm_migrations');
    expect(recorded.rows.map((row) => row.name)).toEqual(['LegacySchemaBaseline1700000000000']);
  }, 60_000);

  it('upgrades a partially migrated legacy database before baselining TypeORM', async () => {
    const library = await createLibrary();
    await query(db, 'DELETE FROM typeorm_migrations');
    await query(db, 'DELETE FROM schema_migrations WHERE version = 5');
    await query(db, 'ALTER TABLE preset_libraries DROP COLUMN move_powers_json');
    try {
      await expect(execFileAsync(process.execPath, ['--import', 'tsx', 'server/scripts/generateMigration.ts', 'Probe', '--check'], {
        env: { ...process.env, PRESET_DB_CONNECTION: connectionFor(testDatabase) },
      })).rejects.toThrow(/Legacy migrations are pending/);
      await migrate(db);
      const read = await call('GET', `/${library.ownerCode}`);
      expect(read.status).toBe(200);
      expect(read.body.movePowers).toEqual([]);
      expect((await query<{ version: number }>(db, 'SELECT version FROM schema_migrations WHERE version = 5')).rows).toHaveLength(1);
      expect((await query<{ name: string }>(db, 'SELECT name FROM typeorm_migrations')).rows).toHaveLength(1);
    } finally {
      await migrate(db);
    }
  }, 60_000);

  it('generates a migration from entity changes against the baselined database', async () => {
    const env = { ...process.env, PRESET_DB_CONNECTION: connectionFor(testDatabase) };
    const check = await execFileAsync(process.execPath, ['--import', 'tsx', 'server/scripts/generateMigration.ts', 'Probe', '--check'], { env });
    expect(check.stdout).toContain('No changes in database schema were found');
    await query(db, 'ALTER TABLE user_presets DROP COLUMN source_library_id');
    const source = await getOrm(db);
    const runner = source.createQueryRunner();
    let migrationName: string | undefined;
    try {
      const generated = await execFileAsync(process.execPath, ['--import', 'tsx', 'server/scripts/generateMigration.ts', 'RestoreColumn', '--dryrun'], { env });
      expect(generated.stdout).toMatch(/ALTER TABLE .*user_presets.* ADD .*source_library_id/i);
      expect(generated.stdout).toContain('export class RestoreColumn');
      const code = generated.stdout.slice(generated.stdout.indexOf('export class '));
      const loaded = await import(/* @vite-ignore */ `data:text/javascript,${encodeURIComponent(code)}`);
      const Migration = Object.values(loaded)[0] as new () => { name?: string; up: () => Promise<void>; down: () => Promise<void> };
      const migration = new Migration();
      migrationName = migration.name ?? migration.constructor.name;
      source.migrations.push(migration);
      await migrate(db);
      expect(await runner.hasColumn('user_presets', 'source_library_id')).toBe(true);
      await migrate(db);
      const applied = await query<{ name: string }>(
        db, 'SELECT name FROM typeorm_migrations WHERE name = @name', { name: migrationName },
      );
      expect(applied.rows).toHaveLength(1);
    } finally {
      if (migrationName) {
        source.migrations.pop();
        await query(db, 'DELETE FROM typeorm_migrations WHERE name = @name', { name: migrationName });
      }
      if (!(await runner.hasColumn('user_presets', 'source_library_id'))) {
        await query(db, 'ALTER TABLE user_presets ADD source_library_id NVARCHAR(100) NULL');
      }
      await runner.release();
    }
  }, 60_000);

  it('creates a library and reads it with either code', async () => {
    const created = await call('POST', '', { name: 'Test' });
    const { readCode, ownerCode } = created.body;
    const timestamp = await query<{ value: string }>(db,
      "SELECT CONVERT(VARCHAR(23), created_at, 126) + 'Z' AS value FROM preset_libraries WHERE id = @id",
      { id: created.body.library.id });
    expect(created.body.library.createdAt).toBe(timestamp.rows[0].value);
    const asReader = await call('GET', `/${readCode}`);
    expect(asReader.body.role).toBe('reader');
    expect(asReader.body.library.createdAt).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/);
    expect((await call('GET', `/${ownerCode}`)).body.role).toBe('owner');
    expect(JSON.stringify(asReader.body)).not.toMatch(/hash/i);
    expect((await call('GET', '/nope')).status).toBe(404);
  });

  it('loads the library and game relationships through TypeORM', async () => {
    const created = await call('POST', '', { name: 'Test' });
    const { ownerCode, library } = created.body;
    await call('POST', `/${ownerCode}/presets`, { revision: 1, presets: [preset('A')] });
    const game = await call('POST', `/../nuzlockes/${ownerCode}/games`, { name: 'Red', generation: 1 });
    const run = await call('POST', `/../nuzlockes/${ownerCode}/runs`, { title: 'Run', gameId: game.body.game.id });
    expect(run.status).toBe(201);
    const manager = (await getOrm(db)).manager;
    const entity = await manager.findOne(LibraryEntity, {
      where: { id: library.id },
      relations: { presets: true, games: true, runs: true },
    });
    expect(entity?.presets?.map((row) => row.build_name)).toEqual(['A']);
    expect(entity?.games?.map((row) => row.name)).toEqual(['Red']);
    expect(entity?.runs?.map((row) => row.title)).toEqual(['Run']);
    const runEntity = await manager.findOne(RunEntity, {
      where: { id: run.body.run.id },
      relations: { game: true },
    });
    expect(runEntity?.game?.name).toBe('Red');
  });

  it('persists move powers with owner access and revision checks', async () => {
    const { ownerCode, readCode } = await createLibrary();
    const movePowers = [{ generation: 9, move: 'Mega Drain', basePower: 60 }];
    expect((await call('PUT', `/${readCode}/move-powers`, { revision: 1, movePowers })).status).toBe(403);
    expect((await call('PUT', `/${ownerCode}/move-powers`, { revision: 1, movePowers: [{ ...movePowers[0], basePower: -1 }] })).status).toBe(422);
    const saved = await call('PUT', `/${ownerCode}/move-powers`, { revision: 1, movePowers });
    expect(saved.status).toBe(200);
    expect(saved.body.library.revision).toBe(2);
    expect((await call('GET', `/${readCode}`)).body.movePowers).toEqual(movePowers);
    expect((await call('PUT', `/${ownerCode}/move-powers`, { revision: 1, movePowers: [] })).status).toBe(409);
    expect((await call('PUT', `/${ownerCode}/move-powers`, { revision: 2, movePowers: [] })).status).toBe(200);
    expect((await call('GET', `/${readCode}`)).body.movePowers).toEqual([]);
  });

  it('uploads with partial success and reports duplicates and errors per index', async () => {
    const { ownerCode, readCode } = await createLibrary();
    const result = await call('POST', `/${ownerCode}/presets`, {
      revision: 1,
      idempotencyKey: 'a',
      presets: [preset('A'), { ...preset('B'), species: 'Notamon' }, preset('a'), preset('C')],
    });
    expect(result.status).toBe(200);
    expect(result.body.created).toHaveLength(2);
    expect(result.body.errors.map((e: { index: number }) => e.index)).toEqual([1]);
    expect(result.body.duplicates.map((e: { index: number }) => e.index)).toEqual([2]);
    expect(result.body.library.revision).toBe(2);
    expect((await call('GET', `/${readCode}`)).body.presets).toHaveLength(2);
  });

  it('is idempotent for a repeated key', async () => {
    const { ownerCode } = await createLibrary();
    const body = { revision: 1, idempotencyKey: 'same', presets: [preset('A')] };
    const first = await call('POST', `/${ownerCode}/presets`, body);
    const retry = await call('POST', `/${ownerCode}/presets`, body);
    expect(retry.status).toBe(200);
    expect(retry.body.library.revision).toBe(first.body.library.revision);
    expect((await call('GET', `/${ownerCode}`)).body.presets).toHaveLength(1);
  });

  it('serializes competing writes and idempotent retries', async () => {
    const { ownerCode } = await createLibrary();
    const body = { revision: 1, idempotencyKey: 'same', presets: [preset('A')] };
    const retries = await Promise.all([
      call('POST', `/${ownerCode}/presets`, body),
      call('POST', `/${ownerCode}/presets`, body),
    ]);
    expect(retries.map((response) => response.status)).toEqual([200, 200]);
    expect(retries[0].body).toEqual(retries[1].body);
    const competing = await Promise.all([
      call('POST', `/${ownerCode}/presets`, { revision: 2, presets: [preset('B')] }),
      call('POST', `/${ownerCode}/presets`, { revision: 2, presets: [preset('C')] }),
    ]);
    expect(competing.map((response) => response.status).sort()).toEqual([200, 409]);
    expect((await call('GET', `/${ownerCode}`)).body.presets).toHaveLength(2);
  });

  it('rejects stale revisions and read-code mutations', async () => {
    const { ownerCode, readCode } = await createLibrary();
    expect((await call('POST', `/${ownerCode}/presets`, { revision: 5, presets: [preset('A')] })).status).toBe(409);
    expect((await call('POST', `/${readCode}/presets`, { revision: 1, presets: [preset('A')] })).status).toBe(403);
  });

  it('updates and deletes presets using revisions', async () => {
    const { ownerCode } = await createLibrary();
    const upload = await call('POST', `/${ownerCode}/presets`, { revision: 1, presets: [preset('A')] });
    const id = upload.body.created[0].id as string;

    const patched = await call('PATCH', `/${ownerCode}/presets/${id}`, {
      revision: 2,
      changes: { nature: 'Modest', id: 'hijack' },
    });
    expect(patched.status).toBe(200);
    expect(patched.body.preset.nature).toBe('Modest');
    expect(patched.body.preset.id).toBe(id);
    expect(patched.body.library.revision).toBe(3);

    expect((await call('PATCH', `/${ownerCode}/presets/${id}`, { revision: 2, changes: {} })).status).toBe(409);
    expect(
      (await call('PATCH', `/${ownerCode}/presets/${id}`, { revision: 3, changes: { moves: ['Fakemove'] } })).status,
    ).toBe(422);

    expect((await call('DELETE', `/${ownerCode}/presets/${id}?revision=3`)).status).toBe(200);
    expect((await call('GET', `/${ownerCode}`)).body.presets).toHaveLength(0);
    expect((await call('DELETE', `/${ownerCode}/presets/not-a-guid?revision=4`)).status).toBe(404);
  });

  it('persists fight order and reorders in one revision', async () => {
    const { ownerCode } = await createLibrary();
    const upload = await call('POST', `/${ownerCode}/presets`, {
      revision: 1,
      presets: [preset('A', { index: 1 }), preset('B', { index: 2 })],
    });
    const [a, b] = upload.body.created as { id: string; index: number }[];
    expect([a.index, b.index]).toEqual([1, 2]);

    const reordered = await call('POST', `/${ownerCode}/reorder`, {
      revision: 2,
      order: [{ id: a.id, index: 2 }, { id: b.id, index: 1 }],
    });
    expect(reordered.status).toBe(200);
    expect(reordered.body.library.revision).toBe(3);
    const stored = (await call('GET', `/${ownerCode}`)).body.presets as { id: string; index: number }[];
    expect(stored.find((entry) => entry.id === a.id)?.index).toBe(2);

    expect((await call('POST', `/${ownerCode}/reorder`, { revision: 2, order: [{ id: a.id, index: 1 }] })).status).toBe(409);
    expect((await call('POST', `/${ownerCode}/reorder`, { revision: 3, order: [{ id: a.id, index: -1 }] })).status).toBe(400);
    const unknown = '00000000-0000-4000-8000-000000000000';
    expect((await call('POST', `/${ownerCode}/reorder`, {
      revision: 3, order: [{ id: a.id, index: 10 }, { id: unknown, index: 1 }],
    })).status).toBe(404);
    const afterFailedReorder = (await call('GET', `/${ownerCode}`)).body;
    expect(afterFailedReorder.library.revision).toBe(3);
    expect(afterFailedReorder.presets.find((entry: { id: string }) => entry.id === a.id).index).toBe(2);
  });

  it('rotates codes and revokes the old ones', async () => {
    const { ownerCode, readCode } = await createLibrary();
    const rotated = await call('POST', `/${ownerCode}/rotate-codes`);
    expect(rotated.status).toBe(200);
    expect((await call('GET', `/${readCode}`)).status).toBe(404);
    expect((await call('POST', `/${ownerCode}/presets`, { revision: 1, presets: [preset('A')] })).status).toBe(404);
    expect((await call('GET', `/${rotated.body.ownerCode}`)).body.role).toBe('owner');
  });

  it('answers CORS preflight for allowed origins', async () => {
    const response = await fetch(base, { method: 'OPTIONS', headers: { Origin: 'http://app.test' } });
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe('http://app.test');
  });

  describe('nuzlocke runs', () => {
    const nuzlocke = (method: string, path: string, body?: unknown) =>
      call(method, `/../nuzlockes${path}`, body);

    it('creates a run from a game, saves encounters and box, and cascades with the library', async () => {
      const { readCode, ownerCode } = await createLibrary();
      const game = await nuzlocke('POST', `/${ownerCode}/games`, {
        name: 'Emerald',
        generation: 3,
        routes: [{ name: 'Route 101', encounters: ['Zigzagoon'] }, { name: 'Route 102' }],
      });
      expect(game.status).toBe(201);
      expect((await nuzlocke('POST', `/${ownerCode}/games`, { name: 'emerald', generation: 3 })).status).toBe(409);

      const created = await nuzlocke('POST', `/${ownerCode}/runs`, { title: 'Run 1', gameId: game.body.game.id });
      expect(created.status).toBe(201);
      const run = created.body.run;
      const timestamp = await query<{ value: string }>(db,
        "SELECT CONVERT(VARCHAR(23), created_at, 126) + 'Z' AS value FROM nuzlocke_runs WHERE id = @id",
        { id: run.id });
      expect(run.createdAt).toBe(timestamp.rows[0].value);
      expect(run.inventory).toEqual([]);
      expect(run.encounters.map((entry: { route: string }) => entry.route)).toEqual(['Route 101', 'Route 102']);
      expect(run.encounters[0].options).toEqual(['Zigzagoon']);

      const encounters = [{ ...run.encounters[0], species: 'Zigzagoon', status: 'caught' }, run.encounters[1]];
      const saved = await nuzlocke('PATCH', `/${ownerCode}/runs/${run.id}`, { revision: 1, encounters });
      expect(saved.status).toBe(200);
      const box = [{ id: 'set-1', species: 'Zigzagoon' }];
      const boxed = await nuzlocke('PATCH', `/${ownerCode}/runs/${run.id}`, { revision: 2, box, partyIds: ['set-1'] });
      expect(boxed.body.run).toMatchObject({ revision: 3, partyIds: ['set-1'] });
      expect(boxed.body.run.encounters[0].species).toBe('Zigzagoon');
      expect((await nuzlocke('PATCH', `/${ownerCode}/runs/${run.id}`, { revision: 2, box })).status).toBe(409);

      const asReader = await nuzlocke('GET', `/${readCode}/runs/${run.id}`);
      expect(asReader.body.run.box).toEqual(box);
      expect((await nuzlocke('PATCH', `/${readCode}/runs/${run.id}`, { revision: 3, box })).status).toBe(403);

      const overview = await nuzlocke('GET', `/${readCode}`);
      expect(overview.body.runs[0]).toMatchObject({ title: 'Run 1', caught: 1, dead: 0, encounterCount: 2 });

      expect((await nuzlocke('DELETE', `/${ownerCode}/games/${game.body.game.id}`)).status).toBe(204);
      const retainedRun = (await nuzlocke('GET', `/${ownerCode}/runs/${run.id}`)).body.run;
      expect(retainedRun.gameName).toBe('Emerald');
      expect(retainedRun.gameId).toBeUndefined();
      expect((await nuzlocke('DELETE', `/${ownerCode}/runs/${run.id}`)).status).toBe(204);
    });

    it('updates games only within their library and preserves case-insensitive uniqueness', async () => {
      const first = await createLibrary();
      const second = await createLibrary();
      const created = await nuzlocke('POST', `/${first.ownerCode}/games`, {
        name: 'Emerald', generation: 3, routes: [{ name: 'Route 101' }],
      });
      const id = created.body.game.id;
      await nuzlocke('POST', `/${first.ownerCode}/games`, { name: 'Ruby', generation: 3 });
      expect((await nuzlocke('PUT', `/${second.ownerCode}/games/${id}`, { name: 'Other', generation: 3 })).status).toBe(404);
      expect((await nuzlocke('DELETE', `/${second.ownerCode}/games/${id}`)).status).toBe(404);
      expect((await nuzlocke('PUT', `/${first.ownerCode}/games/${id}`, { name: 'ruby', generation: 3 })).status).toBe(409);
      const updated = await nuzlocke('PUT', `/${first.ownerCode}/games/${id}`, {
        name: 'Sapphire', generation: 3, routes: [{ name: 'Route 102' }],
      });
      expect(updated.status).toBe(200);
      expect(updated.body.game).toMatchObject({ id, name: 'Sapphire', routes: [{ name: 'Route 102', encounters: [] }] });
      expect((await nuzlocke('GET', `/${first.readCode}`)).body.games.map((game: { name: string }) => game.name))
        .toEqual(['Ruby', 'Sapphire']);
      expect((await nuzlocke('GET', `/${second.readCode}`)).body.games).toEqual([]);
    });

    it('rolls back game deletion if detaching its runs fails', async () => {
      const { ownerCode } = await createLibrary();
      const game = await nuzlocke('POST', `/${ownerCode}/games`, { name: 'Emerald', generation: 3 });
      const run = await nuzlocke('POST', `/${ownerCode}/runs`, { title: 'Run', gameId: game.body.game.id });
      await query(db, "CREATE TRIGGER test_fail_run_update ON nuzlocke_runs AFTER UPDATE AS THROW 51000, 'Test failure', 1");
      try {
        expect((await nuzlocke('DELETE', `/${ownerCode}/games/${game.body.game.id}`)).status).toBe(500);
        const overview = await nuzlocke('GET', `/${ownerCode}`);
        expect(overview.body.games.map((entry: { id: string }) => entry.id)).toContain(game.body.game.id);
        expect((await nuzlocke('GET', `/${ownerCode}/runs/${run.body.run.id}`)).body.run.gameId).toBe(game.body.game.id);
      } finally {
        await query(db, 'DROP TRIGGER test_fail_run_update');
      }
    });

    it('saves inventory independently and supports older runs', async () => {
      const { ownerCode } = await createLibrary();
      const created = await nuzlocke('POST', `/${ownerCode}/runs`, { title: 'Run', gameName: 'Red', generation: 1 });
      const run = created.body.run;
      await query(db, "UPDATE nuzlocke_runs SET data_json = JSON_MODIFY(data_json, '$.inventory', NULL) WHERE id = @id", { id: run.id });
      expect((await nuzlocke('GET', `/${ownerCode}/runs/${run.id}`)).body.run.inventory).toEqual([]);
      expect((await nuzlocke('PATCH', `/${ownerCode}/runs/${run.id}`, {
        revision: 1, inventory: [{ name: 'Potion', quantity: 0 }],
      })).status).toBe(422);
      const saved = await nuzlocke('PATCH', `/${ownerCode}/runs/${run.id}`, {
        revision: 1, inventory: [{ name: 'Potion', quantity: 3 }],
      });
      expect(saved.body.run.inventory).toEqual([{ name: 'Potion', quantity: 3 }]);
      await nuzlocke('PATCH', `/${ownerCode}/runs/${run.id}`, { revision: 2, title: 'Renamed' });
      expect((await nuzlocke('GET', `/${ownerCode}/runs/${run.id}`)).body.run.inventory)
        .toEqual([{ name: 'Potion', quantity: 3 }]);
      expect((await nuzlocke('PATCH', `/${ownerCode}/runs/${run.id}`, { revision: 3, inventory: [] })).body.run.inventory).toEqual([]);
    });

    it('serializes competing run updates with the same revision', async () => {
      const { ownerCode } = await createLibrary();
      const created = await nuzlocke('POST', `/${ownerCode}/runs`, { title: 'Run', gameName: 'Red', generation: 1 });
      const id = created.body.run.id;
      const updates = await Promise.all([
        nuzlocke('PATCH', `/${ownerCode}/runs/${id}`, { revision: 1, title: 'First' }),
        nuzlocke('PATCH', `/${ownerCode}/runs/${id}`, { revision: 1, title: 'Second' }),
      ]);
      expect(updates.map((response) => response.status).sort()).toEqual([200, 409]);
      const saved = await nuzlocke('GET', `/${ownerCode}/runs/${id}`);
      expect(saved.body.run.revision).toBe(2);
      expect(['First', 'Second']).toContain(saved.body.run.title);
    });

    it('rejects invalid encounters', async () => {
      const { ownerCode } = await createLibrary();
      const created = await nuzlocke('POST', `/${ownerCode}/runs`, { title: 'Run', gameName: 'Red', generation: 1 });
      const run = created.body.run;
      const response = await nuzlocke('PATCH', `/${ownerCode}/runs/${run.id}`, {
        revision: 1,
        encounters: [{ route: 'Route 1', status: 'caught' }],
      });
      expect(response.status).toBe(422);
    });
  });
});
