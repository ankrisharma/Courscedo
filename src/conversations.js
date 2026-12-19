import { randomUUID } from 'node:crypto';
import { withLibrary } from './document-library.js';
import { HttpError } from './document-tests.js';

const leaseTime = 2 * 60 * 1000;
const pending = "('queued', 'running')";

export function createConversations(database, answer, onError) {
  function use(operation) {
    return withLibrary(database, db => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS conversations (
          id TEXT PRIMARY KEY, email TEXT NOT NULL REFERENCES course_accounts(email) ON DELETE CASCADE,
          course TEXT NOT NULL, title TEXT NOT NULL, updated INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS conversation_owner ON conversations(email, course, updated DESC);
        CREATE TABLE IF NOT EXISTS conversation_turns (
          number INTEGER PRIMARY KEY, conversation TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
          request_id TEXT NOT NULL, question TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'answered', 'error')),
          answer TEXT, lease TEXT, expires INTEGER, UNIQUE(conversation, request_id)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS conversation_pending ON conversation_turns(conversation) WHERE status IN ${pending};
      `);
      return operation(db);
    });
  }

  function conversation(db, email, course, id) {
    const row = db.prepare('SELECT id, title, updated FROM conversations WHERE id = ? AND email = ? AND course = ?')
      .get(id, email, course);
    if (!row) throw new HttpError(404, 'Chat not found.');
    return row;
  }

  function read(db, email, course, id) {
    return {
      ...conversation(db, email, course, id),
      turns: db.prepare('SELECT number, question, status, answer FROM conversation_turns WHERE conversation = ? ORDER BY number')
        .all(id).map(turn => ({ ...turn, answer: turn.answer ? JSON.parse(turn.answer) : null })),
    };
  }

  function enqueue(db, email, course, id, requestId, question) {
    conversation(db, email, course, id);
    const existing = db.prepare('SELECT question FROM conversation_turns WHERE conversation = ? AND request_id = ?')
      .get(id, requestId);
    if (existing) {
      if (existing.question !== question) throw new HttpError(409, 'This request already belongs to a different question.');
      return;
    }
    if (db.prepare(`SELECT 1 FROM conversation_turns WHERE conversation = ? AND status IN ${pending}`).get(id)) {
      throw new HttpError(409, 'Wait for the current answer or start another chat.');
    }
    const first = !db.prepare('SELECT 1 FROM conversation_turns WHERE conversation = ?').get(id);
    db.prepare("INSERT INTO conversation_turns (conversation, request_id, question, status) VALUES (?, ?, ?, 'queued')")
      .run(id, requestId, question);
    if (first) {
      const characters = Array.from(question.replace(/\s+/gu, ' '));
      db.prepare('UPDATE conversations SET title = ? WHERE id = ?')
        .run(characters.length > 58 ? characters.slice(0, 57).join('') + '…' : characters.join(''), id);
    }
    db.prepare('UPDATE conversations SET updated = ? WHERE id = ?').run(Date.now(), id);
  }

  function claim() {
    const lease = randomUUID();
    const now = Date.now();
    return use(db => db.prepare(`
      UPDATE conversation_turns SET status = 'running', lease = ?, expires = ?
        WHERE number = (SELECT number FROM conversation_turns WHERE status = 'queued'
                        OR (status = 'running' AND expires <= ?) ORDER BY number LIMIT 1)
      RETURNING number, question, lease,
        (SELECT course FROM conversations WHERE id = conversation_turns.conversation) AS course
    `).get(lease, now + leaseTime, now));
  }

  let working = false;
  async function drain() {
    if (working) return;
    working = true;
    try {
      for (let job = claim(); job; job = claim()) {
        const heartbeat = setInterval(() => {
          try {
            use(db => db.prepare('UPDATE conversation_turns SET expires = ? WHERE number = ? AND lease = ?')
              .run(Date.now() + leaseTime, job.number, job.lease));
          } catch (error) { onError(error); }
        }, leaseTime / 3);
        heartbeat.unref();
        let result;
        try { result = await answer(job.course, job.question); }
        catch (error) { onError(error); }
        finally { clearInterval(heartbeat); }
        use(db => db.prepare(`
          UPDATE conversation_turns SET status = ?, answer = ?, lease = NULL, expires = NULL
           WHERE number = ? AND lease = ?
        `).run(result ? 'answered' : 'error', result ? JSON.stringify(result) : null, job.number, job.lease));
      }
    } catch (error) { onError(error); }
    finally { working = false; }
  }

  return {
    start() {
      const timer = setInterval(drain, 5000);
      timer.unref();
      void drain();
    },
    list(email, course) {
      return use(db => db.prepare(`
        SELECT id, title, updated, EXISTS (
          SELECT 1 FROM conversation_turns WHERE conversation = conversations.id AND status IN ${pending}
        ) AS pending FROM conversations WHERE email = ? AND course = ?
         ORDER BY updated DESC, rowid DESC
      `).all(email, course));
    },
    create(email, course, first) {
      const id = first?.requestId ?? randomUUID();
      const thread = use(db => {
        db.exec('BEGIN IMMEDIATE');
        db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING')
          .run(id, email, course, 'New chat', Date.now());
        if (first) enqueue(db, email, course, id, first.requestId, first.question);
        db.exec('COMMIT');
        return read(db, email, course, id);
      });
      if (first) setImmediate(drain);
      return thread;
    },
    read(email, course, id) {
      return use(db => read(db, email, course, id));
    },
    send(email, course, id, requestId, question) {
      const thread = use(db => {
        db.exec('BEGIN IMMEDIATE');
        enqueue(db, email, course, id, requestId, question);
        db.exec('COMMIT');
        return read(db, email, course, id);
      });
      setImmediate(drain);
      return thread;
    },
  };
}
