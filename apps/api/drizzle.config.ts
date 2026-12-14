import dotenv from 'dotenv';
import { defineConfig } from 'drizzle-kit';

dotenv.config({ quiet: true });

const url = process.env.DATABASE_URL;
if (!url) {
  throw new Error(
    'DATABASE_URL is not set. Copy apps/api/.env.example to apps/api/.env and fill it in.',
  );
}

export default defineConfig({
  dialect: 'postgresql',
  // The schema is split across files; this folder is the single source of truth.
  schema: './src/db/schema/index.ts',
  // Generated SQL migrations (committed to Git) live here.
  out: './drizzle',
  dbCredentials: { url },
  // Print the SQL and fail loudly when something is wrong.
  verbose: true,
  strict: true,
});
