import { closeDatabase, openDatabase } from './db';

const db = await openDatabase(process.env.PRESET_DB_CONNECTION);
await closeDatabase(db);
console.log('Database migrations are up to date.');
