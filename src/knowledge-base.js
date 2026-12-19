import { randomUUID } from 'node:crypto';
import { documentId, withLibrary } from './document-library.js';
import { HttpError } from './document-tests.js';

export function courseKnowledgeBase(database, materials) {
  function transaction(course, operation) {
    return withLibrary(database, db => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS course_releases (
          course TEXT PRIMARY KEY,
          draft TEXT NOT NULL, published TEXT NOT NULL,
          draft_version INTEGER NOT NULL DEFAULT 1, published_version INTEGER NOT NULL DEFAULT 1,
          tested_version INTEGER, test_run TEXT, published_at TEXT
        );
        CREATE TABLE IF NOT EXISTS course_files (
          course TEXT NOT NULL, id TEXT NOT NULL, filename TEXT NOT NULL, bytes BLOB NOT NULL,
          test_issue TEXT, PRIMARY KEY (course, id)
        );
        BEGIN IMMEDIATE;
      `);
      const lookup = db.prepare('SELECT * FROM course_releases WHERE course = ?');
      let state = lookup.get(course);
      if (!state) {
        const ids = [];
        for (const file of materials[course] ?? []) ids.push(saveFile(db, course, file));
        const initial = JSON.stringify(ids);
        db.prepare('INSERT INTO course_releases (course, draft, published) VALUES (?, ?, ?)').run(course, initial, initial);
        state = lookup.get(course);
      }
      const result = operation(db, state);
      db.exec('COMMIT');
      return result;
    });
  }

  const metadata = (db, state, version) => db.prepare(`
    SELECT file.id, filename, length(bytes) AS size, test_issue
      FROM json_each(?) member JOIN course_files file ON file.course = ? AND file.id = member.value
     ORDER BY CAST(member.key AS INTEGER)
  `).all(state[version], state.course);
  const uploads = (db, state, version) => db.prepare(`
    SELECT filename, bytes
      FROM json_each(?) member JOIN course_files file ON file.course = ? AND file.id = member.value
     ORDER BY CAST(member.key AS INTEGER)
  `).all(state[version], state.course).map(file => ({ ...file, bytes: Buffer.from(file.bytes) }));

  function updateDraft(db, state, ids) {
    db.prepare(`
      UPDATE course_releases SET draft = ?, draft_version = draft_version + 1, tested_version = NULL, test_run = NULL
       WHERE course = ?
    `).run(JSON.stringify(ids), state.course);
  }

  return {
    published(course) {
      return transaction(course, (db, state) => uploads(db, state, 'published'));
    },
    overview(course) {
      return transaction(course, (db, state) => ({
        published: metadata(db, state, 'published'),
        draft: metadata(db, state, 'draft'),
        publishedVersion: state.published_version,
        draftVersion: state.draft_version,
        publishedAt: state.published_at,
        changed: state.draft !== state.published,
        tested: state.tested_version === state.draft_version,
      }));
    },
    save(course, files) {
      return transaction(course, (db, state) => {
        const ids = new Map(metadata(db, state, 'draft').map(file => [file.filename, file.id]));
        for (const file of files) ids.set(file.filename, saveFile(db, course, file));
        if (JSON.stringify([...ids.values()]) !== state.draft) updateDraft(db, state, [...ids.values()]);
      });
    },
    remove(course, id) {
      return transaction(course, (db, state) => {
        const ids = JSON.parse(state.draft);
        if (!ids.includes(id)) throw new HttpError(404, 'This file is no longer in the draft.');
        updateDraft(db, state, ids.filter(value => value !== id));
      });
    },
    restorePublished(course) {
      return transaction(course, (db, state) => {
        const draft = metadata(db, state, 'draft');
        const names = new Set(draft.map(file => file.filename));
        const missing = metadata(db, state, 'published').filter(file => !names.has(file.filename));
        if (missing.length) updateDraft(db, state, [...missing, ...draft].map(file => file.id));
      });
    },
    beginTest(course) {
      return transaction(course, (db, state) => {
        const files = metadata(db, state, 'draft');
        if (!files.length) throw new HttpError(422, 'Add readable documents to the draft first.');
        if (files.some(file => file.test_issue)) throw new HttpError(422, 'Remove or replace unreadable draft files before testing.');
        const run = randomUUID();
        db.prepare('UPDATE course_releases SET tested_version = NULL, test_run = ? WHERE course = ?').run(run, course);
        return { run, revision: state.draft_version, files: uploads(db, state, 'draft') };
      });
    },
    finishTest(course, test, passed) {
      return transaction(course, (db, state) => {
        if (state.test_run !== test.run || state.draft_version !== test.revision) return false;
        db.prepare('UPDATE course_releases SET tested_version = ?, test_run = NULL WHERE course = ?')
          .run(passed ? test.revision : null, course);
        return passed;
      });
    },
    publish(course, revision) {
      return transaction(course, (db, state) => {
        if (state.draft === state.published) throw new HttpError(409, 'The draft matches the published materials.');
        if (revision !== state.draft_version || state.tested_version !== revision) {
          throw new HttpError(409, 'Run passing tests against the current draft before publishing.');
        }
        db.prepare(`
          UPDATE course_releases SET published = draft, published_version = published_version + 1, published_at = ?
           WHERE course = ?
        `).run(new Date().toISOString(), course);
      });
    },
  };
}

function saveFile(db, course, { filename, bytes, testIssue = null }) {
  const id = documentId(filename, bytes);
  db.prepare(`
    INSERT INTO course_files (course, id, filename, bytes, test_issue) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (course, id) DO NOTHING
  `).run(course, id, filename, bytes, testIssue);
  return id;
}
