import { QueueClient } from '@vercel/queue';
import { createApp } from './app.js';
import { loadCourseMaterials } from './course-materials.js';
import { postgresStore } from './course-store.js';
import { vercelUploads } from './vercel-uploads.js';

export const chatTopic = 'courscedo-chats';
export const queue = new QueueClient({ region: 'iad1' });

export async function loadVercelApp() {
  const connection = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!connection || !process.env.BLOB_READ_WRITE_TOKEN) {
    throw new Error('Courscedo requires Postgres and a private Blob store.');
  }
  const database = postgresStore(connection);
  return createApp({
    database, courseMaterials: await loadCourseMaterials(), secureCookies: true, trustProxy: 1,
    checkHealth: () => database(null, db => db.get('SELECT 1')),
    dispatchChat: job => queue.send(chatTopic, job, { delaySeconds: 3 }), fileUploads: vercelUploads(database),
  });
}

let app;
export const vercelApp = () => app ??= loadVercelApp().catch(error => {
  app = undefined;
  throw error;
});
