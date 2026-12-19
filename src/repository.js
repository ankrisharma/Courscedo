import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, extname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PDFParse } from 'pdf-parse';
import { decodeText, extractOtherPassages, jsonPassages } from './document-formats.js';
import { dimensions, embed, indexFormat, normalizeVector, splitText } from './models.js';

export const defaultChunking = { size: 220, overlap: 20 };
const schema = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sources (
  source_id TEXT PRIMARY KEY, title TEXT NOT NULL, path TEXT NOT NULL, version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('current', 'archived')), fingerprint TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS passages (
  source_id TEXT NOT NULL REFERENCES sources(source_id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL, locator TEXT NOT NULL, page INTEGER, text TEXT NOT NULL,
  embedding BLOB NOT NULL CHECK (length(embedding) = 1536),
  PRIMARY KEY (source_id, ordinal)
);`;
const commonWords = new Set('a an and are can do does for from how i in is it me my of on or should the to was were what when where which who will with you your'.split(' '));
const columns = 's.source_id, s.title, s.version, s.status, p.ordinal, p.page, p.locator, p.text';
const joined = 'FROM sources s JOIN passages p USING (source_id)';
const archiveFilter = "(s.status = 'current' OR ?)";
const space = value => value.trim().replace(/\s+/gu, ' ');
export const words = value => value.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const parseJson = value => JSON.parse(value.replace(/^\uFEFF/, ''));

function catalogPassages(source, catalog) {
  if (!isObject(catalog) || !Array.isArray(catalog.records) ||
      catalog.source_id !== source.source_id || catalog.version !== source.version) {
    throw new Error('Catalog source ID and version must match the manifest and records must be an array');
  }
  const ids = new Set();
  return catalog.records.map(record => {
    const id = record?.record_id;
    if (!isObject(record) || typeof id !== 'string' || !id.trim() || ids.has(id)) {
      throw new Error('Each catalog record requires a unique, non-empty record_id');
    }
    ids.add(id);
    const text = Object.entries(record).map(([key, value]) =>
      `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`).join('\n');
    return { locator: id, page: null, text };
  });
}

function parsePage({ num: page, text }, tables, sourceId) {
  const tableLines = new Set(tables.flatMap(table => table.map(row => space(row.join(' ')))));
  const lines = text.split('\n').map(line => line.trim()).filter(line =>
    !tableLines.has(space(line)) && !line.startsWith(`${sourceId} |`) && !/^[A-Z\d-]+\s*\|\s*Page \d+ of \d+$/i.test(line));
  const body = lines.join('\n');
  const sections = [...body.matchAll(/^([A-Z]{2,}-\d+)[ \t]+\S.*$/gm)];
  const prose = sections.map((section, i) => ({
    locator: section[1], page, text: space(body.slice(section.index, sections[i + 1]?.index)),
  }));
  if (!prose.length && body.trim()) prose.push({ locator: `page-${page}`, page, text: space(body) });
  const rows = tables.flatMap(([headers, ...items], table) => items.flatMap((row, i) => {
    const fields = row.flatMap((cell, column) => cell?.trim()
      ? [`${space(headers[column] || `Column ${column + 1}`)}: ${space(cell)}`] : []);
    return fields.length ? [{ locator: `table-${page}-${table + 1}-row-${i + 1}`, page, text: fields.join(' | ') }] : [];
  }));
  return [...prose, ...rows];
}

export async function extractPassages(source, bytes) {
  if (source.extension === '.json') return catalogPassages(source, parseJson(bytes.toString('utf8')));
  const parser = new PDFParse({ data: new Uint8Array(bytes), isEvalSupported: false, stopAtErrors: true });
  try {
    const { pages } = await parser.getText({ pageJoiner: '' });
    const tables = new Map((await parser.getTable()).pages.map(({ num, tables }) => [num, tables]));
    const passages = pages.flatMap(page => parsePage(page, tables.get(page.num) ?? [], source.source_id));
    if (!passages.length) throw new Error('PDF contains no extractable text');
    return passages;
  } finally {
    await parser.destroy();
  }
}

async function prepare(source, bytes, chunking) {
  return vectorize(await extractPassages(source, bytes), chunking);
}

async function vectorize(sections, chunking) {
  const passages = [];
  for (const section of sections) {
    for (const text of await splitText(section.text, chunking)) passages.push({ ...section, text });
  }
  const vectors = await embed(passages.map(passage => passage.text));
  return passages.map((passage, i) => ({ ...passage, embedding: Buffer.from(vectors[i].buffer) }));
}

function saveSource(db, source, passages) {
  db.prepare('DELETE FROM sources WHERE source_id = ?').run(source.source_id);
  db.prepare('INSERT INTO sources VALUES (?, ?, ?, ?, ?, ?)')
    .run(source.source_id, source.title, source.path, source.version, source.status, source.fingerprint);
  const insert = db.prepare('INSERT INTO passages VALUES (?, ?, ?, ?, ?, ?)');
  passages.forEach((part, i) => insert.run(source.source_id, i + 1, part.locator, part.page, part.text, part.embedding));
}

function initialize(db) {
  db.exec(schema);
  db.prepare("INSERT OR IGNORE INTO settings VALUES ('index_format', ?)").run(indexFormat);
  checkFormat(db);
}

function checkFormat(db) {
  if (db.prepare("SELECT value FROM settings WHERE key = 'index_format'").get()?.value !== indexFormat) {
    throw new Error('Incompatible vector index. Ingest into a new database.');
  }
}

const fingerprints = db => new Map(db.prepare('SELECT source_id, fingerprint FROM sources ORDER BY source_id').all()
  .map(({ source_id, fingerprint }) => [source_id, fingerprint]));

export async function ingest(database, manifest, chunking = defaultChunking) {
  const { size, overlap } = chunking;
  if (!Number.isInteger(size) || !Number.isInteger(overlap) || overlap < 0 || size <= overlap || size > 220) {
    throw new Error('Chunk settings must satisfy 0 <= overlap < size <= 220');
  }
  const entries = parseJson(await readFile(manifest, 'utf8'));
  if (!Array.isArray(entries)) throw new Error('Expected an array of sources');
  await mkdir(dirname(database), { recursive: true });
  const db = new DatabaseSync(database);
  try {
    initialize(db);
    const previous = fingerprints(db);
    const staged = [];
    const ids = new Set();
    const summary = { indexed: [], unchanged: [], removed: [] };
    for (const source of entries) {
      if (!isObject(source) || ![source.source_id, source.title, source.path].every(value => typeof value === 'string' && value.trim())
          || source.source_id.length > 160 || ids.has(source.source_id) || !Number.isSafeInteger(source.version) || source.version < 1
          || !['current', 'archived'].includes(source.status)) throw new Error('Invalid or duplicate source metadata');
      ids.add(source.source_id);
      const path = resolve(dirname(manifest), source.path);
      const extension = extname(path).toLowerCase();
      if (!['.pdf', '.json'].includes(extension)) throw new Error(`${source.source_id}: use PDF or JSON`);
      const bytes = await readFile(path);
      const settings = extension === '.pdf' ? chunking : defaultChunking;
      const row = { ...source, path, extension };
      row.fingerprint = createHash('sha256')
        .update(JSON.stringify([row.source_id, row.title, path, row.version, row.status, settings, 'node-pdf-v1']))
        .update(bytes).digest('hex');
      if (row.fingerprint === previous.get(row.source_id)) summary.unchanged.push(row.source_id);
      else {
        const passages = await prepare(row, bytes, settings);
        staged.push({ row, passages });
        summary.indexed.push({ source_id: row.source_id, passages: passages.length });
      }
    }
    db.exec('BEGIN IMMEDIATE');
    if (JSON.stringify([...fingerprints(db)]) !== JSON.stringify([...previous])) {
      throw new Error('The index changed during ingestion. Run ingestion again.');
    }
    for (const { row, passages } of staged) saveSource(db, row, passages);
    summary.removed = [...previous.keys()].filter(id => !ids.has(id));
    for (const id of summary.removed) db.prepare('DELETE FROM sources WHERE source_id = ?').run(id);
    const set = db.prepare('INSERT OR REPLACE INTO settings VALUES (?, ?)');
    set.run('pdf_chunk_size', String(size));
    set.run('pdf_chunk_overlap', String(overlap));
    db.exec('COMMIT');
    return summary;
  } finally {
    db.close();
  }
}

export class InvalidDocument extends Error {}

async function readUpload({ filename, bytes }, index) {
  const extension = extname(filename).toLowerCase();
  if (!bytes.length) throw new InvalidDocument('The file is empty.');
  const prefix = extension === '.pdf' ? 'UPLOAD-PDF' : 'UPLOAD-DOC';
  const source = { source_id: `${prefix}-${index + 1}`, version: 1, title: filename, path: filename,
    extension, status: 'current', fingerprint: '' };
  let sections;
  let unpaginatedText = false;
  try {
    if (extension === '.pdf') {
      sections = await extractPassages(source, bytes);
    } else if (extension === '.json') {
      const value = parseJson(decodeText(bytes));
      if (isObject(value) && 'source_id' in value && 'version' in value && 'records' in value) {
        const { source_id, version } = value;
        if (typeof source_id !== 'string' || !source_id.trim() || source_id.length > 160 ||
          !Number.isSafeInteger(version) || version < 1) throw new Error('Invalid catalog metadata');
        Object.assign(source, { source_id, version });
        sections = catalogPassages(source, value);
      } else {
        unpaginatedText = true;
        sections = jsonPassages(value);
      }
    } else {
      unpaginatedText = true;
      sections = await extractOtherPassages(extension, bytes);
    }
  } catch (cause) {
    throw new InvalidDocument('Could not extract readable text. Check the file or convert it to a supported format.', { cause });
  }
  sections = sections.filter(section => section.text.trim());
  if (!sections.length) throw new InvalidDocument('No readable text found.');
  return { source, sections, unpaginatedText };
}

export async function inspectUploads(uploads) {
  const inspected = [];
  for (const [index, upload] of uploads.entries()) {
    let testIssue = null;
    try {
      await readUpload(upload, index);
    } catch (error) {
      if (!(error instanceof InvalidDocument)) throw error;
      testIssue = error.message;
    }
    inspected.push({ ...upload, testIssue });
  }
  return inspected;
}

export async function indexUploads(db, uploads, { course = false } = {}) {
  initialize(db);
  const documents = [];
  const unpaginatedSources = new Set();
  const ids = new Set();
  for (const [index, upload] of uploads.entries()) {
    const { filename } = upload;
    let parsed;
    try {
      parsed = await readUpload(upload, index);
    } catch (cause) {
      if (!(cause instanceof InvalidDocument)) throw cause;
      throw new InvalidDocument(`${filename}: ${cause.message}`, { cause });
    }
    const { source, sections, unpaginatedText } = parsed;
    if (course) source.source_id = `COURSE-DOC-${index + 1}`;
    if (ids.has(source.source_id)) throw new InvalidDocument(`${filename}: duplicate source ID ${source.source_id}.`);
    ids.add(source.source_id);
    if (unpaginatedText) unpaginatedSources.add(source.source_id);
    const passages = await vectorize(sections, defaultChunking);
    saveSource(db, source, passages);
    documents.push({ source_id: source.source_id, passages: passages.length, filename });
  }
  return { documents, unpaginatedSources };
}

export function openRepository(database, options = { readOnly: true }) {
  const db = new DatabaseSync(database, options);
  if (options.readOnly) {
    try { checkFormat(db); }
    catch (error) { db.close(); throw error; }
  }
  return db;
}

export function getPassage(db, sourceId, version, ordinal) {
  return db.prepare(`SELECT ${columns} ${joined}
    WHERE s.source_id = ? AND s.version = ? AND p.ordinal = ?`).get(sourceId, version, ordinal);
}

export function relatedSections(db, locator, archived) {
  return db.prepare(`SELECT ${columns} ${joined}
    WHERE ${archiveFilter} AND p.locator = ? AND p.page IS NOT NULL
    ORDER BY s.version DESC, s.source_id, p.ordinal`).all(Number(archived), locator);
}

export async function search(db, query, { limit = 5, archived = false, weight = 0 } = {}) {
  const candidates = db.prepare(`SELECT ${columns}, p.embedding ${joined}
    WHERE ${archiveFilter}`).all(Number(archived));
  if (!candidates.length) return [];
  const queryChunks = await embed(await splitText(query));
  const average = new Float64Array(dimensions);
  for (const chunk of queryChunks) chunk.forEach((value, i) => { average[i] += value; });
  const queryVector = normalizeVector(average);
  const terms = [...new Set(words(query).filter(term => !commonWords.has(term)))].sort();
  const matches = candidates.map(candidate => new Set(words(candidate.text)));
  const weights = terms.map(term => Math.log1p(candidates.length / (1 + matches.filter(set => set.has(term)).length)));
  const total = weights.reduce((sum, value) => sum + value, 0) || 1;
  return candidates.map(({ embedding, ...passage }, index) => {
    const floats = new DataView(embedding.buffer, embedding.byteOffset, embedding.byteLength);
    const semantic = queryVector.reduce((sum, value, i) => sum + value * floats.getFloat32(i * 4, true), 0);
    const lexical = terms.reduce((sum, term, i) => sum + (matches[index].has(term) ? weights[i] : 0), 0) / total;
    return { ...passage, score: (1 - weight) * semantic + weight * lexical };
  }).sort((a, b) => (b.score - a.score) || (a.source_id < b.source_id ? -1 : a.source_id > b.source_id ? 1 : 0)
    || a.ordinal - b.ordinal).slice(0, limit);
}
