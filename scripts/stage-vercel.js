import { cp, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { contentSecurityPolicy } from '../src/http-policy.js';

const configuredOrigin = process.argv[2] || process.env.COURSCEDO_BACKEND_URL;
let backend;
try {
  backend = new URL(configuredOrigin);
  if (backend.protocol !== 'https:' || backend.username || backend.password ||
      backend.pathname !== '/' || backend.search || backend.hash) throw new Error();
} catch {
  console.error('Provide the deployed backend HTTPS origin, for example npm run stage:vercel -- https://backend.example.com');
  process.exit(1);
}

const output = fileURLToPath(new URL('../data/vercel-site/', import.meta.url));
await mkdir(join(output, 'public'), { recursive: true });
for (const file of ['index.html', 'signup.html', 'api.html', 'assets']) {
  const source = fileURLToPath(new URL(`../public/${file}`, import.meta.url));
  await cp(source, join(output, 'public', file), { recursive: true });
}

const config = {
  $schema: 'https://openapi.vercel.sh/vercel.json',
  framework: null,
  outputDirectory: 'public',
  headers: [{
    source: '/:path*',
    headers: [
      { key: 'Content-Security-Policy', value: contentSecurityPolicy },
      { key: 'Referrer-Policy', value: 'no-referrer' },
      { key: 'X-Content-Type-Options', value: 'nosniff' },
    ],
  }],
  rewrites: [
    { source: '/signup', destination: '/signup.html' },
    { source: '/docs', destination: '/api.html' },
    { source: '/openapi.json', destination: `${backend.origin}/openapi.json` },
    { source: '/v1/:path*', destination: `${backend.origin}/v1/:path*` },
  ],
};
await writeFile(join(output, 'vercel.json'), JSON.stringify(config, null, 2) + '\n');
console.log(`Vercel website staged at ${output}`);
