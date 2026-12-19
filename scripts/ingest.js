import { parseArgs } from 'node:util';
import { database, manifest } from '../src/config.js';
import { defaultChunking, ingest } from '../src/repository.js';

const { values } = parseArgs({ options: {
  db: { type: 'string' }, manifest: { type: 'string' },
  'chunk-size': { type: 'string' }, overlap: { type: 'string' },
} });
const chunking = {
  size: Number(values['chunk-size'] ?? defaultChunking.size),
  overlap: Number(values.overlap ?? defaultChunking.overlap),
};
const result = await ingest(values.db ?? database, values.manifest ?? manifest, chunking);
console.log(JSON.stringify(result, null, 2));
