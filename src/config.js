import { fileURLToPath } from 'node:url';

const local = path => fileURLToPath(new URL(path, import.meta.url));
export const database = process.env.KNOWLEDGE_DB_PATH || local('../data/knowledge.sqlite3');
export const manifest = local('../fixtures/pilot/manifest.json');
