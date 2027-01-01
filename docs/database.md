# Backend database and migrations

The backend uses SQL Server via `msnodesqlv8` and TypeORM. Its entity schemas and
relationships are defined in `server\entities.ts`; the repository modules in
`server` contain typed data-access operations. The game-to-run relationship is
not a database foreign key: deleting a game detaches its runs transactionally.
For example, `presetRepository(manager).find(libraryId, presetId)` returns a
typed preset or `null`. Use the transaction's entity manager for every
repository involved in a transaction.

The default connection uses Windows authentication and the `Pokemans` database
on `(localdb)\ProjectModels` with ODBC Driver 17. The database must already
exist. To use another database, set `PRESET_DB_CONNECTION` in the environment
before running a command; the backend does not load `.env.local` itself. The
connection needs permission to read and write the application's tables, and
permission to apply schema changes when migrations are pending.

## Applying migrations

```powershell
npm run db:migrate
```

Starting the backend also applies pending migrations automatically:

```powershell
npm run server
```

The original migrations in `server\db.ts` still run first and use their
existing `schema_migrations` history. TypeORM then records its baseline and
subsequent migrations in `typeorm_migrations`. Existing databases retain their
data and original history; new databases are built by the same legacy
migrations before the TypeORM baseline. TypeORM schema synchronization is
disabled.

## Changing the schema

1. Apply all existing migrations to a **development** database, then update the
   entity schema in `server\entities.ts`.
2. Set `PRESET_DB_CONNECTION` to that development database, and generate a
   migration:

   ```powershell
   npm run db:migration:generate -- AddExample
   ```

3. Review the generated JavaScript in `server\migrations` carefully, including
   its `up` and `down` SQL. TypeORM compares entities to the connected database;
   drift or an incorrect mapping can produce destructive changes. Back up
   production data before applying a migration.
4. Apply the migration with `npm run db:migrate`, and commit it alongside the
   entity and repository changes. Add integration tests for the new behavior.

Use `npm run db:migration:generate -- AddExample --dryrun` to inspect generated
SQL without writing a file, or `--check` to verify there is no schema diff.
Generation refuses databases with missing or pending migration history. Do not
edit the legacy migrations or use TypeORM's automatic schema synchronization.

Backend integration tests use a temporary SQL Server database and may skip if
SQL Server is unavailable. Set `PRESET_TEST_CONNECTION` to use a different
server for tests; it must permit creating and dropping the temporary database.
