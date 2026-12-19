import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const libraryKeyPattern = /^[a-f0-9]{64}$/;
export const maxDocumentBytes = 12 * 1024 * 1024;
export const courseIds = ['human-edge', 'data-paradox', 'digital-age'];
export const documentId = (filename, bytes) =>
  createHash('sha256').update(JSON.stringify(filename)).update(bytes).digest('hex');

export function courseLibraryKey(key, course) {
  return course ? createHash('sha256').update(JSON.stringify([key, course])).digest('hex') : key;
}

export function withLibrary(database, operation) {
  const db = new DatabaseSync(`${database}.library.sqlite3`);
  try {
    db.exec(`
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS documents (
        library_key TEXT NOT NULL, id TEXT NOT NULL, filename TEXT NOT NULL,
        size INTEGER NOT NULL, content BLOB NOT NULL, added_at INTEGER NOT NULL, test_issue TEXT,
        PRIMARY KEY (library_key, id)
      );
    `);
    const hasTestIssue = () => db.prepare("SELECT 1 FROM pragma_table_info('documents') WHERE name = 'test_issue'").get();
    if (!hasTestIssue()) {
      db.exec('BEGIN IMMEDIATE');
      if (!hasTestIssue()) db.exec('ALTER TABLE documents ADD COLUMN test_issue TEXT');
      db.exec('COMMIT');
    }
    return operation(db);
  } finally {
    db.close();
  }
}

export function listDocuments(database, key, provided = []) {
  const supplied = new Set(provided.map(file => file.id));
  const saved = withLibrary(database, db => db.prepare(`
    SELECT id, filename, size, test_issue FROM documents WHERE library_key = ?
    ORDER BY added_at DESC, filename COLLATE NOCASE, id
  `).all(key));
  return [...provided.map(({ bytes, ...metadata }) => metadata), ...saved.filter(file => !supplied.has(file.id))];
}

export function readCourseDocuments(database, key, provided) {
  const supplied = new Set(provided.map(file => file.id));
  const saved = withLibrary(database, db => db.prepare(`
    SELECT id, filename, content FROM documents WHERE library_key = ? AND test_issue IS NULL
    ORDER BY filename COLLATE NOCASE, id
  `).all(key));
  return [...provided, ...saved.filter(file => !supplied.has(file.id))
    .map(({ filename, content }) => ({ filename, bytes: Buffer.from(content) }))];
}

export function saveDocuments(database, key, uploads, provided = []) {
  const supplied = new Set(provided.map(file => file.id));
  return withLibrary(database, db => {
    db.exec('BEGIN IMMEDIATE');
    const insert = db.prepare(`
      INSERT INTO documents (library_key, id, filename, size, content, added_at, test_issue)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (library_key, id) DO NOTHING
    `);
    const now = Date.now();
    let added = 0;
    for (const { filename, bytes, testIssue } of uploads) {
      const id = documentId(filename, bytes);
      if (supplied.has(id)) continue;
      added += insert.run(key, id, filename, bytes.length, bytes, now, testIssue).changes;
    }
    db.exec('COMMIT');
    return added;
  });
}

export function removeDocument(database, key, id) {
  return withLibrary(database, db => db.prepare('DELETE FROM documents WHERE library_key = ? AND id = ?')
    .run(key, id).changes > 0);
}

export function readDocuments(database, key, ids, provided = []) {
  const supplied = new Map(provided.map(file => [file.id, file]));
  return withLibrary(database, db => {
    db.exec('BEGIN');
    const findDocument = db.prepare('SELECT filename, size, test_issue FROM documents WHERE library_key = ? AND id = ?');
    const documents = ids.map(id => supplied.get(id) ?? findDocument.get(key, id));
    if (documents.some(row => !row)) return { missing: true };
    const unreadable = documents.find(row => row.test_issue);
    if (unreadable) return { unreadable };
    if (documents.reduce((sum, row) => sum + row.size, 0) >= maxDocumentBytes) return { tooLarge: true };
    const read = db.prepare('SELECT filename, content FROM documents WHERE library_key = ? AND id = ?');
    return { uploads: ids.map(id => {
      if (supplied.has(id)) return supplied.get(id);
      const { filename, content } = read.get(key, id);
      return { filename, bytes: Buffer.from(content) };
    }) };
  });
}
