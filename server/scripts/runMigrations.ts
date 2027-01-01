import { closeDatabase, openDatabase } from '../database/db';

const db = await openDatabase(process.env.PRESET_DB_CONNECTION);
await closeDatabase(db);
console.log('Database migrations are up to date.');
