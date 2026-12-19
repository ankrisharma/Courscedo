import express from 'express';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { answerQuestion, citationEvidence, newTrace, redactPersonalData, traceError } from './rag.js';
import { evaluateDocumentBatch, HttpError, readMultipart, readRun, readUploads, runDocumentTests, statusValues, validateQuestion } from './document-tests.js';
import { courseIds, courseLibraryKey, libraryKeyPattern, listDocuments, maxDocumentBytes, readCourseDocuments,
  removeDocument, saveDocuments } from './document-library.js';
import { indexUploads, inspectUploads, InvalidDocument, isObject, openRepository } from './repository.js';
import { courseKnowledgeBase } from './knowledge-base.js';
import { AccountExists, clearAccountAttempts, countAccountAttempt, getSession, saveAccount, sessionCookie, sessionId,
  sessionLifetime, signIn, signOut, validEmail } from './course-access.js';
import { createConversations } from './conversations.js';
import { contentSecurityPolicy } from './http-policy.js';

const publicDirectory = fileURLToPath(new URL('../public/', import.meta.url));
const unavailable = 'The knowledge assistant is temporarily unavailable';
const round = number => Math.round(number * 10) / 10;
const windowSize = 1024;
function requireMultipart(req, _res, next) {
  if (!req.is('multipart/form-data')) throw new HttpError(415, 'Send multipart form data.');
  next();
}

function requestedCourse(req) {
  const course = req.get('X-Course');
  if (course !== undefined && !courseIds.includes(course)) throw new HttpError(422, 'Choose a valid course.');
  return course;
}

function libraryKey(req, course = requestedCourse(req)) {
  const key = req.get('X-Document-Library');
  if (!libraryKeyPattern.test(key ?? '')) throw new HttpError(400, 'Provide a valid document library key.');
  return courseLibraryKey(key, course);
}

async function limitAccountAttempts(database, address, max, action) {
  if (!await countAccountAttempt(database, `${action}:${address}`, max)) {
    throw new HttpError(429, `Too many ${action} attempts. Try again in 15 minutes.`);
  }
}

const counts = () => ({ requests: 0, client_errors: 0, server_errors: 0, questions_completed: 0, fallbacks: 0,
  input_tokens: 0, output_tokens: 0, blocked_passages: 0, blocked_questions: 0,
  pii_blocked_passages: 0, pii_redactions: 0, invalid_model_outputs: 0, document_cases_failed: 0, document_cases_errored: 0 });

function metrics() {
  const totals = counts();
  const statuses = {};
  const stages = {};
  const rate = (count, total) => total ? Number((count / total).toFixed(4)) : null;
  return {
    observe(status, trace, requestDuration) {
      totals.requests++;
      if (status >= 400 && status < 500) totals.client_errors++;
      if (status >= 500) totals.server_errors++;
      if (trace.answer_status) totals.questions_completed++;
      if (['partial', 'fallback'].includes(trace.answer_status)) totals.fallbacks++;
      if (trace.blocked_question) totals.blocked_questions++;
      for (const key of ['input_tokens', 'output_tokens', 'blocked_passages', 'pii_blocked_passages',
        'pii_redactions', 'invalid_model_outputs', 'document_cases_failed', 'document_cases_errored']) totals[key] += trace[key];
      statuses[status] = (statuses[status] ?? 0) + 1;
      for (const [name, duration] of Object.entries({ request: requestDuration, retrieval: trace.retrieval_ms,
        generation: trace.generation_ms })) {
        if (name !== 'request' && !duration) continue;
        const stage = stages[name] ??= { calls: 0, total_ms: 0, samples: [] };
        stage.samples[stage.calls % windowSize] = duration;
        stage.calls++;
        stage.total_ms += duration;
      }
    },
    snapshot() {
      const summary = Object.fromEntries(Object.entries(stages).map(([name, { calls, total_ms, samples }]) => {
        const sorted = [...samples].sort((a, b) => a - b);
        const percentile = fraction => round(sorted[Math.ceil(sorted.length * fraction) - 1]);
        return [name, { calls, total_ms: round(total_ms), mean_ms: round(total_ms / calls), samples: sorted.length,
          p50_ms: percentile(.5), p95_ms: percentile(.95), p99_ms: percentile(.99) }];
      }));
      return { ...totals, http_statuses: statuses,
        error_rate: rate(totals.client_errors + totals.server_errors, totals.requests),
        fallback_rate: rate(totals.fallbacks, totals.questions_completed), stages: summary };
    },
  };
}

export function createApp({ database, log = event => console.log(JSON.stringify(event)), evaluation, courseMaterials = {},
  legacy = false, secureCookies = false, dispatchChat, fileUploads, trustProxy = false, checkHealth }) {
  const app = express();
  const stats = metrics();
  const knowledge = courseKnowledgeBase(database, courseMaterials);
  const chats = createConversations(database, async (course, question) =>
    answerFromUploads(await knowledge.published(course), question, newTrace()), error => {
      const trace = newTrace();
      traceError(trace, 'chat_job', error);
      log({ route: 'chat_job', ...trace });
    }, dispatchChat);
  app.locals.startBackgroundChats = () => chats.start();
  app.locals.processChat = (job, retry) => chats.process(job, retry);
  app.set('trust proxy', trustProxy);
  const authCookieOptions = req => ({ httpOnly: true, sameSite: 'strict', secure: secureCookies || req.secure, path: '/' });
  const accountFor = req => getSession(database, sessionId(req));
  const courseRequired = req => {
    const course = requestedCourse(req);
    if (!course) throw new HttpError(422, 'Choose a course.');
    return course;
  };
  const courseAccess = async (req, course, owner = false) => {
    const account = await accountFor(req);
    if (!account) throw new HttpError(401, 'Sign in to continue.');
    if (!account.courses.includes(course) || (owner && account.role !== 'owner')) {
      if (!owner) throw new HttpError(403, 'Your account does not have access to this course.');
      throw new HttpError(403, 'Course owner access is required for this course.');
    }
    return account;
  };
  const allowOwner = async (req, res, next) => {
    res.locals.course = courseRequired(req);
    res.locals.owner = await courseAccess(req, res.locals.course, true);
    next();
  };
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    const id = randomUUID().replaceAll('-', '');
    const started = performance.now();
    const trace = res.locals.trace = newTrace();
    res.set({ 'X-Request-ID': id, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
    const page = req.path.toLowerCase().replace(/\/$/, '') || '/';
    if (['/', '/signup', '/docs'].includes(page) || page.startsWith('/assets/')) {
      res.set('Content-Security-Policy', fileUploads?.contentSecurityPolicy ?? contentSecurityPolicy);
    }
    if (['/', '/signup'].includes(page) || page.startsWith('/v1/')) res.set('Cache-Control', 'no-store');
    if (req.path.startsWith('/v1/') && req.path !== '/v1/metrics') {
      const observe = status => {
        const duration = performance.now() - started;
        stats.observe(status, trace, duration);
        log({ request_id: id, route: req.route?.path ?? 'unmatched', status_code: status,
          duration_ms: round(duration), ...trace,
          retrieval_ms: round(trace.retrieval_ms), generation_ms: round(trace.generation_ms) });
      };
      res.once('finish', () => observe(res.statusCode));
      res.once('close', () => {
        if (res.writableFinished) return;
        trace.error_stage ??= 'response';
        trace.error_type ??= 'ClientDisconnected';
        observe(499);
      });
    }
    next();
  });
  if (!legacy) app.use('/v1', (req, _res, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.get('X-Requested-With') !== 'IncedoCourseAssistant') {
      throw new HttpError(403, 'This request must come from the course app.');
    }
    next();
  });
  app.use('/assets', express.static(join(publicDirectory, 'assets'), { index: false }));
  app.get('/healthz', async (_req, res) => {
    await checkHealth?.();
    res.set('Cache-Control', 'no-store').json({ status: 'ok' });
  });
  app.get('/', (_req, res) => res.sendFile(join(publicDirectory, 'index.html')));
  app.get('/signup', (_req, res) => res.sendFile(join(publicDirectory, 'signup.html')));
  app.get('/docs', (_req, res) => res.sendFile(join(publicDirectory, 'api.html')));
  app.get('/openapi.json', (_req, res) => res.json(legacy ? apiSchema : courseApiSchema));
  async function withRepository(res, stage, operation) {
    let db;
    try {
      db = openRepository(database);
      return await operation(db);
    } catch (error) {
      traceError(res.locals.trace, stage, error);
      throw new HttpError(503, unavailable);
    } finally {
      db?.close();
    }
  }

  async function answerFromUploads(uploads, question, trace) {
    if (!uploads.length) throw new HttpError(422, 'This course has no published materials.');
    const db = openRepository(':memory:', {});
    try {
      await indexUploads(db, uploads, { course: true });
      const answer = await answerQuestion(db, question, { profile: 'course', trace });
      const citations = answer.citations.map(({ id, url, ...citation }) => {
        const parameters = Object.fromEntries(new URL(url, 'http://localhost').searchParams);
        return { id, ...citation, evidence: citationEvidence(db, parameters, trace) };
      });
      return { ...answer, citations };
    } finally {
      db.close();
    }
  }

  app.use('/v1/chats', async (req, res, next) => {
    const course = courseRequired(req);
    res.locals.chatCourse = course;
    res.locals.chatAccount = await courseAccess(req, course);
    next();
  });
  app.get('/v1/chats', async (_req, res) => res.json({
    chats: await chats.list(res.locals.chatAccount.email, res.locals.chatCourse),
  }));
  function chatQuestion(body) {
    const { question, requestId } = body ?? {};
    if (typeof requestId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(requestId)) {
      throw new HttpError(422, 'Provide a question request ID.');
    }
    return { requestId, question: redactPersonalData(validateQuestion(question)).text };
  }
  app.post('/v1/chats', express.json({ limit: '16kb' }), async (req, res) => {
    const first = req.body === undefined ? undefined : chatQuestion(req.body);
    res.status(first ? 202 : 201).json(await chats.create(res.locals.chatAccount.email, res.locals.chatCourse, first));
  });
  app.get('/v1/chats/:id', async (req, res) =>
    res.json(await chats.read(res.locals.chatAccount.email, res.locals.chatCourse, req.params.id)));
  app.post('/v1/chats/:id/questions', express.json({ limit: '16kb' }), async (req, res) => {
    const { question, requestId } = chatQuestion(req.body);
    res.status(202).json(await chats.send(res.locals.chatAccount.email, res.locals.chatCourse, req.params.id, requestId, question));
  });

  app.get('/v1/metrics', async (req, res) => {
    if (!legacy && (await accountFor(req))?.role !== 'owner') throw new HttpError(403, 'Course owner access is required.');
    res.json(stats.snapshot());
  });
  app.post('/v1/questions', express.json({ limit: '16kb' }), async (req, res) => {
    if (!isObject(req.body) || Object.keys(req.body).length !== 1) throw new HttpError(422, 'Provide a question field.');
    const question = validateQuestion(req.body.question);
    const course = requestedCourse(req);
    if (course) {
      if (!legacy) await courseAccess(req, course);
      const uploads = legacy
        ? readCourseDocuments(database, libraryKey(req, course), courseMaterials[course] ?? [])
        : await knowledge.published(course);
      return res.json(await answerFromUploads(uploads, question, res.locals.trace));
    }
    if (!legacy) throw new HttpError(422, 'Choose a course.');
    const answer = await withRepository(res, 'question', db =>
      answerQuestion(db, question, { ...evaluation, trace: res.locals.trace }));
    res.json(answer);
  });
  app.get('/v1/session', async (req, res) => res.json({ account: await accountFor(req) }));
  if (!legacy) app.post('/v1/signup', express.json({ limit: '4kb' }), async (req, res) => {
    const { email, password } = req.body ?? {};
    if (!isObject(req.body) || Object.keys(req.body).some(key => !['email', 'password'].includes(key))) {
      throw new HttpError(422, 'Provide an email and password.');
    }
    if (!validEmail(email)) throw new HttpError(422, 'Enter a valid email address.');
    if (typeof password !== 'string' || Array.from(password).length < 15 || password.length > 256) {
      throw new HttpError(422, 'Use a password with 15 to 256 characters.');
    }
    await limitAccountAttempts(database, req.ip, 5, 'signup');
    try {
      await saveAccount(database, { email, password, role: 'learner', courses: courseIds });
    } catch (error) {
      if (error instanceof AccountExists) {
        throw new HttpError(409, 'Could not create an account with these details. Try signing in or use another email.');
      }
      throw error;
    }
    const session = await signIn(database, email, password, sessionId(req));
    if (!session) throw new HttpError(503, 'Your account was created. Sign in to continue.');
    res.cookie(sessionCookie, session.id, { ...authCookieOptions(req), maxAge: sessionLifetime });
    res.status(201).json({ account: session.account });
  });
  app.post('/v1/session', express.json({ limit: '4kb' }), async (req, res) => {
    const { email, password } = req.body ?? {};
    if (typeof email !== 'string' || !email.trim() || email.length > 254 ||
        typeof password !== 'string' || !password || password.length > 256) {
      throw new HttpError(422, 'Enter your email and password.');
    }
    const address = req.ip;
    await limitAccountAttempts(database, address, 10, 'sign-in');
    const session = await signIn(database, email, password, sessionId(req));
    if (!session) throw new HttpError(401, 'Email or password is incorrect.');
    await clearAccountAttempts(database, `sign-in:${address}`);
    res.cookie(sessionCookie, session.id, { ...authCookieOptions(req), maxAge: sessionLifetime });
    res.json({ account: session.account });
  });
  app.delete('/v1/session', async (req, res) => {
    await signOut(database, sessionId(req));
    res.clearCookie(sessionCookie, authCookieOptions(req));
    res.json({ account: null });
  });

  app.use('/v1/knowledge-base', allowOwner);
  app.get('/v1/knowledge-base', async (_req, res) => res.json({
    ...await knowledge.overview(res.locals.course), ...(fileUploads && { directUpload: true }),
  }));
  app.post('/v1/knowledge-base/documents', requireMultipart,
    express.raw({ limit: maxDocumentBytes + 64 * 1024, type: 'multipart/form-data', inflate: false }),
    async (req, res) => {
      const form = await readMultipart(req);
      const files = await readUploads(form);
      if (!files.length || [...form.keys()].some(key => key !== 'documents') ||
        new Set(files.map(file => file.filename)).size !== files.length) {
        throw new HttpError(422, 'Choose files with distinct names.');
      }
      if (files.reduce((sum, file) => sum + file.bytes.length, 0) >= maxDocumentBytes) {
        throw new HttpError(413, 'Choose documents under 12 MiB total.');
      }
      const course = res.locals.course;
      await knowledge.save(course, await inspectUploads(files));
      res.json(await knowledge.overview(course));
    });
  if (fileUploads) {
    app.post('/v1/knowledge-base/uploads/token', express.json({ limit: '4kb' }), async (req, res) =>
      res.json(await fileUploads.token(req, res.locals)));
    app.post('/v1/knowledge-base/uploads/finish', express.json({ limit: '8kb' }), async (req, res) => {
      const course = res.locals.course;
      await fileUploads.finish(req.body, res.locals, async files => knowledge.save(course, await inspectUploads(files)));
      res.json(await knowledge.overview(course));
    });
  }
  app.delete('/v1/knowledge-base/documents/:id', async (req, res) => {
    const course = res.locals.course;
    await knowledge.remove(course, req.params.id);
    res.json(await knowledge.overview(course));
  });
  app.post('/v1/knowledge-base/restore-published', async (_req, res) => {
    const course = res.locals.course;
    await knowledge.restorePublished(course);
    res.json(await knowledge.overview(course));
  });
  app.post('/v1/knowledge-base/tests', requireMultipart,
    express.raw({ limit: '64kb', type: 'multipart/form-data', inflate: false }),
    async (req, res) => {
      const { cases, ids, uploads } = await readRun(req);
      if (ids.length || uploads.length) throw new HttpError(422, 'Tests for publication must use the complete draft.');
      const course = res.locals.course;
      const test = await knowledge.beginTest(course);
      const report = await evaluateDocumentBatch(cases, test.files, res.locals.trace, { course: true, database, source: 'draft' });
      const evidenceCheck = report.cases.some(entry => entry.status === 'answered' && entry.expected_text && entry.evidence.length);
      const tested = await knowledge.finishTest(course, test, !report.failed && !report.error && evidenceCheck);
      res.json({ ...report, revision: test.revision, tested });
    });
  app.post('/v1/knowledge-base/publish', express.json({ limit: '4kb' }), async (req, res) => {
    const revision = req.body?.revision;
    if (!Number.isSafeInteger(revision)) throw new HttpError(422, 'Provide the tested draft revision.');
    const course = res.locals.course;
    await knowledge.publish(course, revision);
    res.json(await knowledge.overview(course));
  });

  if (legacy) {
    app.get('/v1/citations', async (req, res) => {
      const { source_id, version, ordinal, digest } = req.query;
      const positiveInteger = value => typeof value === 'string' && /^\d+$/.test(value) &&
        Number.isSafeInteger(Number(value)) && Number(value) >= 1;
      if (typeof source_id !== 'string' || !source_id.length || source_id.length > 160 ||
          !positiveInteger(version) || !positiveInteger(ordinal) || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) {
        throw new HttpError(422, 'Provide a source ID, version, ordinal, and citation digest.');
      }
      const passage = await withRepository(res, 'citation', db =>
        citationEvidence(db, { source_id, version, ordinal, digest }, res.locals.trace));
      if (!passage) throw new HttpError(404, 'Citation not found');
      res.json(passage);
    });
    app.get('/v1/document-library', (req, res) => {
      const course = requestedCourse(req);
      res.json({ documents: listDocuments(database, libraryKey(req, course), courseMaterials[course]) });
    });
    app.post('/v1/document-library', requireMultipart,
      express.raw({ limit: maxDocumentBytes + 64 * 1024, type: 'multipart/form-data', inflate: false }),
      async (req, res) => {
        const course = requestedCourse(req);
        const key = libraryKey(req, course);
        const provided = courseMaterials[course];
        const form = await readMultipart(req);
        if ([...form.keys()].some(field => field !== 'documents')) throw new HttpError(422, 'Send documents as files.');
        const uploads = await readUploads(form);
        if (!uploads.length) throw new HttpError(422, 'Choose at least one document.');
        if (uploads.reduce((sum, file) => sum + file.bytes.length, 0) >= maxDocumentBytes) {
          throw new HttpError(413, 'Choose documents under 12 MiB total.');
        }
        const added = saveDocuments(database, key, await inspectUploads(uploads), provided);
        res.json({ added, documents: listDocuments(database, key, provided) });
      });
    app.delete('/v1/document-library/:id', (req, res) => {
      const course = requestedCourse(req);
      const key = libraryKey(req, course);
      const provided = courseMaterials[course];
      if (provided?.some(file => file.id === req.params.id)) throw new HttpError(403, 'Provided course materials are read-only.');
      if (!libraryKeyPattern.test(req.params.id) || !removeDocument(database, key, req.params.id)) {
        throw new HttpError(404, 'Document not found.');
      }
      res.json({ documents: listDocuments(database, key, provided) });
    });
    app.post('/v1/document-tests', requireMultipart,
      express.raw({ limit: '12mb', type: 'multipart/form-data', inflate: false }),
      async (req, res) => {
        const course = requestedCourse(req);
        return res.json(await runDocumentTests(req, database, res.locals.trace, course && libraryKey(req, course), courseMaterials[course]));
      });
  }

  app.use((_req, res) => res.status(404).json({ detail: 'Not found' }));
  app.use((error, _req, res, _next) => {
    traceError(res.locals.trace, 'request', error);
    if (error instanceof HttpError) return res.status(error.status).json({ detail: error.message });
    if (error instanceof InvalidDocument) return res.status(422).json({ detail: error.message });
    if (error.type === 'entity.too.large') return res.status(413).json({ detail: 'The request exceeds the upload size limit.' });
    if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ detail: 'Invalid request.' });
    return res.status(500).json({ detail: unavailable });
  });
  return app;
}

const response = description => ({ 200: { description } });
const requestBody = (mime, schema) => ({ required: true, content: { [mime]: { schema } } });
const libraryHeader = { name: 'X-Document-Library', in: 'header', required: true,
  schema: { type: 'string', pattern: '^[a-f0-9]{64}$' } };
const courseHeader = { name: 'X-Course', in: 'header', required: false,
  schema: { type: 'string', enum: courseIds } };
const documentFiles = { type: 'array', maxItems: 5, items: { type: 'string', format: 'binary' } };
const apiSchema = {
  openapi: '3.0.3',
  info: { title: 'IT Knowledge Assistant', version: '1.0.0' },
  paths: {
    '/v1/metrics': { get: { responses: response('Request metrics') } },
    '/v1/questions': { post: {
      parameters: [courseHeader, { ...libraryHeader, required: false, description: 'Required when a course is selected.' }],
      requestBody: requestBody('application/json', {
        type: 'object', required: ['question'], properties: { question: { type: 'string', minLength: 1, maxLength: 600 } },
      }), responses: response('Answer, claims, and citations'),
    } },
    '/v1/citations': { get: {
      parameters: Object.entries({ source_id: 'string', version: 'integer', ordinal: 'integer', digest: 'string' })
        .map(([name, type]) => ({ name, in: 'query', required: true, schema: { type } })),
      responses: response('Source passage'),
    } },
    '/v1/document-library': {
      get: { parameters: [libraryHeader, courseHeader], responses: response('Saved document metadata') },
      post: {
        parameters: [libraryHeader, courseHeader],
        requestBody: requestBody('multipart/form-data', { type: 'object', required: ['documents'],
          properties: { documents: documentFiles } }),
        responses: response('Number of newly saved documents and updated library'),
      },
    },
    '/v1/document-library/{id}': { delete: {
      parameters: [libraryHeader, courseHeader, { name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      responses: response('Updated library'),
    } },
    '/v1/document-tests': { post: {
      parameters: [courseHeader, { ...libraryHeader, required: false, description: 'Required when testing saved documents.' }],
      requestBody: requestBody('multipart/form-data', { type: 'object', required: ['cases'], properties: {
        cases: { type: 'string', description: `JSON array containing question, expected_status (${statusValues.join(', ')}), and optional expected_text.` },
        documents: documentFiles,
        document_ids: { type: 'array', maxItems: 5, uniqueItems: true, items: { type: 'string' },
          description: 'Repeated IDs from the document library. Provide IDs or attached files.' },
      } }), responses: response('Document test report with verified evidence'),
    } },
  },
};

const ownerOperation = description => ({
  security: [{ session: [] }],
  parameters: [{ ...courseHeader, required: true }],
  responses: response(description),
});
const chatQuestionBody = requestBody('application/json', { type: 'object', required: ['question', 'requestId'],
  properties: { question: { type: 'string', maxLength: 600 }, requestId: { type: 'string', format: 'uuid' } } });
const courseApiSchema = {
  openapi: '3.0.3',
  info: { title: 'Courscedo', version: '1.0.0' },
  components: { securitySchemes: { session: { type: 'apiKey', in: 'cookie', name: sessionCookie } } },
  paths: {
    '/v1/questions': { post: {
      ...apiSchema.paths['/v1/questions'].post,
      security: [{ session: [] }],
      parameters: [{ ...courseHeader, required: true }],
    } },
    '/v1/chats': {
      get: { security: [{ session: [] }], parameters: [{ ...courseHeader, required: true }], responses: response('Chats in the selected course') },
      post: { security: [{ session: [] }], parameters: [{ ...courseHeader, required: true }],
        requestBody: { ...chatQuestionBody, required: false },
        responses: { 201: { description: 'New empty chat' }, 202: { description: 'New chat with a queued question' } } },
    },
    '/v1/chats/{id}': { get: {
      security: [{ session: [] }],
      parameters: [{ ...courseHeader, required: true }, { name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      responses: response('Saved chat and answer statuses'),
    } },
    '/v1/chats/{id}/questions': { post: {
      security: [{ session: [] }],
      parameters: [{ ...courseHeader, required: true }, { name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      requestBody: chatQuestionBody,
      responses: { 202: { description: 'Question saved for background processing' } },
    } },
    '/v1/metrics': { get: { security: [{ session: [] }], responses: response('Request metrics') } },
    '/v1/session': {
      get: { responses: response('Signed-in account or null') },
      post: {
        requestBody: requestBody('application/json', { type: 'object', required: ['email', 'password'],
          properties: { email: { type: 'string', format: 'email' }, password: { type: 'string', format: 'password' } } }),
        responses: response('Signed-in account and session cookie'),
      },
      delete: { responses: response('Session revoked') },
    },
    '/v1/signup': { post: {
      requestBody: requestBody('application/json', { type: 'object', required: ['email', 'password'],
        properties: { email: { type: 'string', format: 'email' },
          password: { type: 'string', minLength: 15, maxLength: 256, format: 'password' } } }),
      responses: { 201: { description: 'Learner account and session cookie' } },
    } },
    '/v1/knowledge-base': { get: ownerOperation('Draft and published course metadata') },
    '/v1/knowledge-base/documents': { post: {
      ...ownerOperation('Updated draft'),
      requestBody: requestBody('multipart/form-data', { type: 'object', required: ['documents'],
        properties: { documents: documentFiles } }),
    } },
    '/v1/knowledge-base/documents/{id}': { delete: {
      ...ownerOperation('Updated draft'),
      parameters: [{ ...courseHeader, required: true }, { name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
    } },
    '/v1/knowledge-base/restore-published': { post: ownerOperation('Draft with missing published files restored') },
    '/v1/knowledge-base/tests': { post: {
      ...ownerOperation('Full-draft test report with verified evidence'),
      requestBody: requestBody('multipart/form-data', { type: 'object', required: ['cases'],
        properties: { cases: apiSchema.paths['/v1/document-tests'].post.requestBody.content['multipart/form-data'].schema.properties.cases } }),
    } },
    '/v1/knowledge-base/publish': { post: {
      ...ownerOperation('Published course version'),
      requestBody: requestBody('application/json', { type: 'object', required: ['revision'],
        properties: { revision: { type: 'integer' } } }),
    } },
  },
};
