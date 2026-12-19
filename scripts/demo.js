import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createApp } from '../src/app.js';
import { manifest } from '../src/config.js';
import { ingest, parseJson } from '../src/repository.js';

const workspace = await mkdtemp(join(tmpdir(), 'knowledge-demo-'));
const database = join(workspace, 'demo.sqlite3');
const demoManifest = join(workspace, 'manifest.json');
const traces = new Map();
let server;
try {
  const sources = parseJson(await readFile(manifest, 'utf8'));
  for (const source of sources) source.path = resolve(dirname(manifest), source.path);
  const catalogSource = sources.find(source => source.source_id === 'SERVICE-CATALOG');
  const catalog = parseJson(await readFile(catalogSource.path, 'utf8'));
  catalogSource.path = join(workspace, 'catalog.json');
  const updateIndex = async () => {
    await writeFile(demoManifest, JSON.stringify(sources));
    await writeFile(catalogSource.path, JSON.stringify(catalog));
    await ingest(database, demoManifest);
  };
  await updateIndex();
  server = createApp({ database, legacy: true, log: trace => traces.set(trace.request_id, trace) }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const request = (path, init) => fetch(origin + path, init);
  async function ask(question) {
    const response = await request('/v1/questions', {
      method: 'POST', body: JSON.stringify({ question }), headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(response.status, 200);
    return { answer: await response.json(), requestId: response.headers.get('x-request-id') };
  }

  const fact = await ask('How do I report a lost company device?');
  assert.equal(fact.answer.status, 'answered');
  const cited = await request(fact.answer.citations[0].url);
  assert.equal(cited.status, 200);
  const passage = await cited.json();
  assert.equal(passage.locator, 'INC-01');
  console.log(JSON.stringify({ step: 'Grounded answer', page: passage.page, locator: passage.locator, trace: traces.get(fact.requestId) }));

  const unsupported = 'Are standard laptops in stock right now?';
  assert.equal((await ask(unsupported)).answer.status, 'fallback');
  const batch = new FormData();
  batch.set('cases', JSON.stringify([{ question: unsupported, expected_status: 'answered' }]));
  const failed = await request('/v1/document-tests', { method: 'POST', body: batch });
  assert.equal(failed.status, 200);
  const report = await failed.json();
  assert.equal(report.failed, 1);
  const failureId = failed.headers.get('x-request-id');
  assert.ok(traces.has(failureId));
  console.log(JSON.stringify({ step: 'Fallback and deliberate failed expectation', failures: report.cases[0].failures, trace: traces.get(failureId) }));

  const queue = (await ask('What internal queue handles a lost-device incident?')).answer;
  assert.equal(queue.status, 'answered');
  assert.equal(queue.citations[0].source_id, 'DESK-HANDOFF');
  assert.equal((await request(queue.citations[0].url)).status, 200);
  console.log(JSON.stringify({ step: 'Service desk guidance', citation_http: 200 }));

  const question = 'Who approves a standard laptop request?';
  const prior = (await ask(question)).answer;
  catalogSource.version = catalog.version = 2;
  catalog.records.find(record => record.record_id === 'CAT-101').approver = 'Department head';
  await updateIndex();
  const updated = (await ask(question)).answer;
  assert.match(updated.answer, /Department head/);
  assert.equal(updated.citations[0].version, 2);
  assert.equal((await request(prior.citations[0].url)).status, 404);
  console.log(JSON.stringify({ step: 'Source update', version: 2, stale_citation_http: 404 }));
} finally {
  if (server) await new Promise(resolve => server.close(resolve));
  await rm(workspace, { recursive: true, force: true });
}
