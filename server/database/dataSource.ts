import { fileURLToPath } from 'node:url';
import sql from 'mssql/msnodesqlv8';
import { DataSource } from 'typeorm';
import { entities } from './entities';

export const DEFAULT_CONNECTION_STRING =
  'Driver={ODBC Driver 17 for SQL Server};Server=(localdb)\\ProjectModels;Database=Pokemans;Trusted_Connection=yes;';

export function createDataSource(connectionString = DEFAULT_CONNECTION_STRING) {
  return new DataSource({
    type: 'mssql',
    driver: sql,
    extra: {
      connectionString,
      driver: 'msnodesqlv8',
      options: { useUTC: true },
    },
    entities,
    migrations: [fileURLToPath(new URL('./migrations/*.js', import.meta.url))],
    migrationsTableName: 'typeorm_migrations',
    synchronize: false,
  });
}

export default createDataSource(process.env.PRESET_DB_CONNECTION);
