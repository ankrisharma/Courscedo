import { randomUUID } from 'node:crypto';
import { documentId } from './document-library.js';
import { HttpError } from './document-tests.js';
import { courseStore } from './course-store.js';

export function courseKnowledgeBase(database, materials) {
  const use = courseStore(database);
  function transaction(course, operation) {
    return use(`knowledge:${course}`, async db => {
      const lookup = 'SELECT * FROM course_releases WHERE course = ?';
      let state = await db.get(lookup, course);
      if (!state) {
        const ids = [];
        for (const file of materials[course] ?? []) ids.push(await saveFile(db, course, file));
        const initial = JSON.stringify(ids);
        await db.run('INSERT INTO course_releases (course, draft, published) VALUES (?, ?, ?)', course, initial, initial);
        state = await db.get(lookup, course);
      }
      return operation(db, state);
    });
  }

  async function filesFor(db, state, version, columns) {
    const ids = JSON.parse(state[version]);
    if (!ids.length) return [];
    const rows = await db.all(`
      SELECT id, filename, ${columns} FROM course_files
       WHERE course = ? AND id IN (${ids.map(() => '?').join(', ')})
    `, state.course, ...ids);
    const byId = new Map(rows.map(row => [row.id, row]));
    return ids.map(id => byId.get(id));
  }

  const metadata = (db, state, version) => filesFor(db, state, version, 'length(bytes) AS size, test_issue');
  const uploads = async (db, state, version) => (await filesFor(db, state, version, 'bytes'))
    .map(({ filename, bytes }) => ({ filename, bytes: Buffer.from(bytes) }));

  function updateDraft(db, state, ids) {
    return db.run(`
      UPDATE course_releases SET draft = ?, draft_version = draft_version + 1, tested_version = NULL, test_run = NULL
       WHERE course = ?
    `, JSON.stringify(ids), state.course);
  }

  return {
    published(course) {
      return transaction(course, (db, state) => uploads(db, state, 'published'));
    },
    overview(course) {
      return transaction(course, async (db, state) => ({
        published: await metadata(db, state, 'published'),
        draft: await metadata(db, state, 'draft'),
        publishedVersion: state.published_version,
        draftVersion: state.draft_version,
        publishedAt: state.published_at,
        changed: state.draft !== state.published,
        tested: state.tested_version === state.draft_version,
      }));
    },
    save(course, files) {
      return transaction(course, async (db, state) => {
        const ids = new Map((await metadata(db, state, 'draft')).map(file => [file.filename, file.id]));
        for (const file of files) ids.set(file.filename, await saveFile(db, course, file));
        if (JSON.stringify([...ids.values()]) !== state.draft) await updateDraft(db, state, [...ids.values()]);
      });
    },
    remove(course, id) {
      return transaction(course, (db, state) => {
        const ids = JSON.parse(state.draft);
        if (!ids.includes(id)) throw new HttpError(404, 'This file is no longer in the draft.');
        return updateDraft(db, state, ids.filter(value => value !== id));
      });
    },
    restorePublished(course) {
      return transaction(course, async (db, state) => {
        const draft = await metadata(db, state, 'draft');
        const names = new Set(draft.map(file => file.filename));
        const missing = (await metadata(db, state, 'published')).filter(file => !names.has(file.filename));
        if (missing.length) await updateDraft(db, state, [...missing, ...draft].map(file => file.id));
      });
    },
    beginTest(course) {
      return transaction(course, async (db, state) => {
        const files = await metadata(db, state, 'draft');
        if (!files.length) throw new HttpError(422, 'Add readable documents to the draft first.');
        if (files.some(file => file.test_issue)) throw new HttpError(422, 'Remove or replace unreadable draft files before testing.');
        const run = randomUUID();
        await db.run('UPDATE course_releases SET tested_version = NULL, test_run = ? WHERE course = ?', run, course);
        return { run, revision: state.draft_version, files: await uploads(db, state, 'draft') };
      });
    },
    finishTest(course, test, passed) {
      return transaction(course, async (db, state) => {
        if (state.test_run !== test.run || state.draft_version !== test.revision) return false;
        await db.run('UPDATE course_releases SET tested_version = ?, test_run = NULL WHERE course = ?',
          passed ? test.revision : null, course);
        return passed;
      });
    },
    publish(course, revision) {
      return transaction(course, (db, state) => {
        if (state.draft === state.published) throw new HttpError(409, 'The draft matches the published materials.');
        if (revision !== state.draft_version || state.tested_version !== revision) {
          throw new HttpError(409, 'Run passing tests against the current draft before publishing.');
        }
        return db.run(`
          UPDATE course_releases SET published = draft, published_version = published_version + 1, published_at = ?
           WHERE course = ?
        `, new Date().toISOString(), course);
      });
    },
  };
}

async function saveFile(db, course, { filename, bytes, testIssue = null }) {
  const id = documentId(filename, bytes);
  await db.run(`
    INSERT INTO course_files (course, id, filename, bytes, test_issue) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (course, id) DO NOTHING
  `, course, id, filename, bytes, testIssue);
  return id;
}
