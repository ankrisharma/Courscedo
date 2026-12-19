import { queue, vercelApp } from '../src/vercel-app.js';

export default queue.handleNodeCallback(async (job, { deliveryCount }) => {
  const app = await vercelApp();
  await app.locals.processChat(job, deliveryCount < 6);
}, { visibilityTimeoutSeconds: 310 });
