import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createApp } from './app.js';
import { database } from './config.js';
import { loadCourseMaterials } from './course-materials.js';
import { bootstrapLocalAccounts } from './course-access.js';

const host = process.env.KNOWLEDGE_HOST || '127.0.0.1';
const port = Number(process.env.PORT || 8001);
await mkdir(dirname(database), { recursive: true });
const credentials = ['127.0.0.1', '::1', 'localhost'].includes(host)
  ? await bootstrapLocalAccounts(database) : undefined;
const app = createApp({ database, courseMaterials: await loadCourseMaterials(),
  secureCookies: process.env.COURSCEDO_SECURE_COOKIES === '1' });
const server = app.listen(port, host, () => {
  app.locals.startBackgroundChats();
  console.info(`Courscedo listening at http://${host}:${server.address().port}/`);
  if (credentials) console.info(`Local sign-in credentials file: ${credentials}`);
});
