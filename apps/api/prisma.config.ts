import { fileURLToPath } from 'node:url';
import { config } from 'dotenv';
import { defineConfig } from 'prisma/config';

const rootEnv = fileURLToPath(new URL('../../.env', import.meta.url));
const loaded = config({ path: rootEnv, quiet: true });

if (loaded.error && !('code' in loaded.error && loaded.error.code === 'ENOENT')) {
  throw new Error('Unable to read the workspace .env file for Prisma. Check its permissions and format.');
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: {
    url: process.env.DIRECT_URL?.trim() || undefined,
    shadowDatabaseUrl: process.env.SHADOW_DATABASE_URL?.trim() || undefined,
  },
});
