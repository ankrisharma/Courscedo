import { vercelSiteConfig } from './scripts/vercel-site-config.js';

export const config = vercelSiteConfig(process.env.COURSCEDO_BACKEND_URL);
