import { contentSecurityPolicy } from '../src/http-policy.js';

export function vercelSiteConfig(backendUrl) {
  let backend;
  try {
    backend = new URL(backendUrl);
    if (backend.protocol !== 'https:' || backend.username || backend.password ||
        backend.pathname !== '/' || backend.search || backend.hash) throw new Error();
  } catch {
    throw new Error('Set COURSCEDO_BACKEND_URL to the hosted backend HTTPS origin without a path.');
  }

  return {
    framework: null,
    installCommand: '',
    buildCommand: '',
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
}
