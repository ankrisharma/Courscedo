import { win32 } from 'node:path';
import { answerQuestion, citationEvidence, newTrace, redactPersonalData, traceError } from './rag.js';
import { indexUploads, isObject, openRepository } from './repository.js';
import { libraryKeyPattern, readDocuments } from './document-library.js';

export class HttpError extends Error {
  constructor(status, detail) {
    super(detail);
    this.status = status;
  }
}

export const statusValues = ['answered', 'partial', 'fallback', 'conflict'];
const caseFields = ['question', 'expected_status', 'expected_text'];
const normalize = value => value.toLowerCase().trim().replace(/\s+/gu, ' ');
const elapsed = start => Math.round((performance.now() - start) * 10) / 10;

export function validateQuestion(value) {
  if (typeof value !== 'string' || !value.trim() || Array.from(value.trim()).length > 600) {
    throw new HttpError(422, 'Enter a question of 1 to 600 characters.');
  }
  return value.trim();
}

export async function readMultipart(req) {
  try {
    return await new Response(req.body, { headers: { 'content-type': req.get('content-type') } }).formData();
  } catch {
    throw new HttpError(400, 'The multipart form data could not be read.');
  }
}

export async function readUploads(form) {
  const files = form.getAll('documents');
  if (files.length > 5 || files.some(file => typeof file === 'string')) {
    throw new HttpError(400, 'Attach up to five documents as files.');
  }
  return Promise.all(files.map(async file =>
    ({ filename: win32.basename(file.name), bytes: Buffer.from(await file.arrayBuffer()) })));
}

export async function readRun(req) {
  const form = await readMultipart(req);
  if (form.getAll('cases').length !== 1 || typeof form.get('cases') !== 'string' ||
      [...form.keys()].some(key => !['cases', 'documents', 'document_ids'].includes(key))) {
    throw new HttpError(422, 'Provide a cases field containing a JSON array.');
  }
  const ids = form.getAll('document_ids');
  if (ids.length && (form.has('documents') || ids.length > 5 || new Set(ids).size !== ids.length ||
      ids.some(id => typeof id !== 'string' || !libraryKeyPattern.test(id)))) {
    throw new HttpError(422, 'Select one to five unique library documents or attach files directly.');
  }
  let entries;
  try { entries = JSON.parse(form.get('cases')); }
  catch { throw new HttpError(422, 'The cases field must contain a JSON array.'); }
  if (!Array.isArray(entries) || !entries.length || entries.length > 10) {
    throw new HttpError(422, 'Provide one to ten test cases.');
  }
  const cases = entries.map((entry, i) => {
    if (!isObject(entry) || Object.keys(entry).some(key => !caseFields.includes(key))) {
      throw new HttpError(422, `Case ${i + 1} has invalid fields.`);
    }
    const { expected_status, expected_text = '' } = entry;
    if (!statusValues.includes(expected_status) || typeof expected_text !== 'string' ||
        Array.from(expected_text.trim()).length > 300) {
      throw new HttpError(422, `Case ${i + 1} has an invalid status or expected text.`);
    }
    return { question: validateQuestion(entry.question), expected_status, expected_text: expected_text.trim() };
  });
  return { cases, ids, uploads: await readUploads(form) };
}

async function evaluateCase(db, entry, requestTrace, unpaginatedSources, profile) {
  const started = performance.now();
  const trace = newTrace();
  const display = { ...entry, question: redactPersonalData(entry.question).text,
    expected_text: redactPersonalData(entry.expected_text).text };
  try {
    const result = await answerQuestion(db, entry.question, { trace, unpaginatedSources, profile });
    const evidence = [];
    const failures = [];
    for (const { id, url } of result.citations) {
      const parameters = Object.fromEntries(new URLSearchParams(url.slice(url.indexOf('?') + 1)));
      const passage = citationEvidence(db, parameters, trace);
      if (passage) evidence.push({ id, ...passage });
      else failures.push(`Citation ${id} could not be verified.`);
    }
    if (result.status !== entry.expected_status) failures.push(`Expected ${entry.expected_status} but received ${result.status}.`);
    if (entry.expected_text && !normalize(result.answer).includes(normalize(entry.expected_text))) {
      failures.push('The answer did not contain the expected text.');
    }
    return { ...display, outcome: failures.length ? 'failed' : 'passed', status: result.status,
      answer: result.answer, evidence, failures, duration_ms: elapsed(started) };
  } catch (error) {
    traceError(requestTrace, trace.error_stage ?? 'document_test', error);
    return { ...display, outcome: 'error', status: null, answer: null, evidence: [],
      failures: ['The pipeline could not complete this case.'], duration_ms: elapsed(started) };
  } finally {
    for (const key of ['retrieval_ms', 'generation_ms', 'input_tokens', 'output_tokens', 'blocked_passages',
      'pii_redactions', 'pii_blocked_passages', 'invalid_model_outputs']) requestTrace[key] += trace[key];
    requestTrace.blocked_question ||= trace.blocked_question;
    requestTrace.profile ??= trace.profile;
    requestTrace.prompt_version ??= trace.prompt_version;
  }
}

export async function runDocumentTests(req, database, trace, courseKey, provided) {
  const { cases, ids, uploads: attached } = await readRun(req);
  if (courseKey && !ids.length) throw new HttpError(422, 'Choose saved documents from this course.');
  let uploads = attached;
  if (ids.length) {
    const key = req.get('X-Document-Library');
    if (!libraryKeyPattern.test(key ?? '')) throw new HttpError(400, 'Provide a valid document library key.');
    const selection = readDocuments(database, courseKey || key, ids, provided);
    if (selection.missing) throw new HttpError(404, 'One or more selected documents are no longer in your library.');
    if (selection.unreadable) {
      const { filename, test_issue } = selection.unreadable;
      throw new HttpError(422, `${filename}: ${test_issue}`);
    }
    if (selection.tooLarge) throw new HttpError(413, 'Choose documents under 12 MiB total.');
    uploads = selection.uploads;
  }
  return evaluateDocumentBatch(cases, uploads, trace, {
    course: Boolean(courseKey), database, source: ids.length ? 'library' : uploads.length ? 'uploads' : 'pilot',
  });
}

export async function evaluateDocumentBatch(cases, uploads, trace, { course, database, source }) {
  const started = performance.now();
  const db = uploads.length ? openRepository(':memory:', {}) : openRepository(database);
  try {
    const { documents, unpaginatedSources } = uploads.length
      ? await indexUploads(db, uploads, { course })
      : { documents: [] };
    const results = [];
    for (const entry of cases) results.push(await evaluateCase(db, entry, trace, unpaginatedSources, course ? 'course' : undefined));
    const counts = { passed: 0, failed: 0, error: 0 };
    for (const result of results) counts[result.outcome]++;
    trace.document_cases_failed = counts.failed;
    trace.document_cases_errored = counts.error;
    return { source,
      documents: documents.map(document => ({ ...document, filename: redactPersonalData(document.filename).text })),
      cases: results, ...counts, duration_ms: elapsed(started) };
  } finally {
    db.close();
  }
}
