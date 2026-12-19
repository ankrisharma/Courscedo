import { cp, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { vercelSiteConfig } from './vercel-site-config.js';

const configuredOrigin = process.argv[2] || process.env.COURSCEDO_BACKEND_URL;
let config;
try {
  config = vercelSiteConfig(configuredOrigin);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

const output = fileURLToPath(new URL('../data/vercel-site/', import.meta.url));
await mkdir(join(output, 'public'), { recursive: true });
for (const file of ['index.html', 'signup.html', 'api.html', 'assets']) {
  const source = fileURLToPath(new URL(`../public/${file}`, import.meta.url));
  await cp(source, join(output, 'public', file), { recursive: true });
}

const staticConfig = { $schema: 'https://openapi.vercel.sh/vercel.json', ...config };
await writeFile(join(output, 'vercel.json'), JSON.stringify(staticConfig, null, 2) + '\n');
console.log(`Vercel website staged at ${output}`);
