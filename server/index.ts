import { createApp } from './app';
import { closeDatabase, openDatabase } from './database/db';

const port = Number(process.env.PORT ?? 3001);
const allowedOrigins = (process.env.ALLOWED_ORIGINS ?? 'http://localhost:5173')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

const db = await openDatabase(process.env.PRESET_DB_CONNECTION);
const app = createApp(db, {
  allowedOrigins,
  trustProxy: process.env.TRUST_PROXY === 'true',
});

const server = app.listen(port, () => {
  console.log(`Preset service listening on http://localhost:${port}`);
});

let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close((error) => {
    void closeDatabase(db)
      .then(() => {
        if (error) throw error;
      })
      .catch((closeError: unknown) => {
        console.error('Failed to shut down the preset service:', closeError);
        process.exitCode = 1;
      });
  });
};

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
