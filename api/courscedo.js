import { vercelApp } from '../src/vercel-app.js';

export default async function handleRequest(req, res) {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/courscedo') {
      const path = url.searchParams.get('__route');
      if (!['/', '/signup', '/docs', '/openapi.json', '/healthz'].includes(path) &&
          !/^\/v1\/[a-z0-9/_-]+$/i.test(path ?? '')) {
        res.statusCode = 404;
        return res.end('Not found');
      }
      url.pathname = path;
    }
    url.searchParams.delete('__route');
    req.url = url.pathname + url.search;
    const app = await vercelApp();
    return app(req, res);
  } catch (error) {
    console.error('Courscedo initialization failed', error.name);
    res.statusCode = 503;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    return res.end(JSON.stringify({ detail: 'Courscedo is temporarily unavailable.' }));
  }
}
