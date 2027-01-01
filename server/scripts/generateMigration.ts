import { spawnSync } from 'node:child_process';
import path from 'node:path';
import {
  closeDatabase,
  createPool,
  DEFAULT_CONNECTION_STRING,
  getOrm,
  LEGACY_MIGRATION_COUNT,
  query,
} from '../database/db';

const name = process.argv[2];
const option = process.argv[3];
if (
  !name ||
  !/^[A-Za-z][A-Za-z0-9_]*$/.test(name) ||
  (option !== undefined && option !== '--check' && option !== '--dryrun') ||
  process.argv.length > 4
) {
  throw new Error(
    'Usage: npm run db:migration:generate -- MigrationName [--check|--dryrun]',
  );
}

const db = createPool(
  process.env.PRESET_DB_CONNECTION ?? DEFAULT_CONNECTION_STRING,
);
try {
  await db.connect();
  const source = await getOrm(db);
  const runner = source.createQueryRunner();
  try {
    if (
      !(await runner.hasTable('schema_migrations')) ||
      !(await runner.hasTable('typeorm_migrations'))
    ) {
      throw new Error(
        'Migration history is missing. Run npm run db:migrate against the development database first.',
      );
    }
    const legacy = await query<{ version: number }>(
      db,
      'SELECT version FROM schema_migrations',
    );
    const versions = new Set(legacy.rows.map((row) => row.version));
    if (
      Array.from(
        { length: LEGACY_MIGRATION_COUNT },
        (_, index) => index + 1,
      ).some((version) => !versions.has(version))
    ) {
      throw new Error(
        'Legacy migrations are pending. Run npm run db:migrate first.',
      );
    }
    const executed = await query<{ name: string }>(
      db,
      'SELECT name FROM typeorm_migrations',
    );
    const applied = new Set(executed.rows.map((row) => row.name));
    if (
      source.migrations.some(
        (migration) =>
          !applied.has(migration.name ?? migration.constructor.name),
      )
    ) {
      throw new Error(
        'TypeORM migrations are pending. Run npm run db:migrate first.',
      );
    }
  } finally {
    await runner.release();
  }
} finally {
  await closeDatabase(db);
}

const args = [
  '--import',
  'tsx',
  path.resolve('node_modules', 'typeorm', 'cli.js'),
  'migration:generate',
  path.join('server', 'database', 'migrations', name),
  '-d',
  path.join('server', 'database', 'dataSource.ts'),
  '--outputJs',
  '--esm',
];
if (option) args.push(option);
const result = spawnSync(process.execPath, args, {
  stdio: 'inherit',
  env: process.env,
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
