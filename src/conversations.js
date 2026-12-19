import { randomUUID } from 'node:crypto';
import { courseStore } from './course-store.js';
import { HttpError } from './document-tests.js';

const leaseTime = 2 * 60 * 1000;
const pending = "('queued', 'running')";

export function createConversations(database, answer, onError, dispatch) {
  const use = courseStore(database);

  async function conversation(db, email, course, id) {
    const row = await db.get('SELECT id, title, updated FROM conversations WHERE id = ? AND email = ? AND course = ?',
      id, email, course);
    if (!row) throw new HttpError(404, 'Chat not found.');
    return row;
  }

  async function read(db, email, course, id) {
    const chat = await conversation(db, email, course, id);
    const turns = await db.all('SELECT number, question, status, answer FROM conversation_turns WHERE conversation = ? ORDER BY number', id);
    return { ...chat, turns: turns.map(turn => ({ ...turn, answer: turn.answer ? JSON.parse(turn.answer) : null })) };
  }

  async function enqueue(db, email, course, id, requestId, question) {
    await conversation(db, email, course, id);
    const existing = await db.get('SELECT question, status FROM conversation_turns WHERE conversation = ? AND request_id = ?', id, requestId);
    if (existing) {
      if (existing.question !== question) throw new HttpError(409, 'This request already belongs to a different question.');
      return;
    }
    if (await db.get(`SELECT 1 FROM conversation_turns WHERE conversation = ? AND status IN ${pending}`, id)) {
      throw new HttpError(409, 'Wait for the current answer or start another chat.');
    }
    const first = !await db.get('SELECT 1 FROM conversation_turns WHERE conversation = ?', id);
    await db.run("INSERT INTO conversation_turns (conversation, request_id, question, status) VALUES (?, ?, ?, 'queued')",
      id, requestId, question);
    if (first) {
      const characters = Array.from(question.replace(/\s+/gu, ' '));
      await db.run('UPDATE conversations SET title = ? WHERE id = ?',
        characters.length > 58 ? characters.slice(0, 57).join('') + '…' : characters.join(''), id);
    }
    await db.run('UPDATE conversations SET updated = ? WHERE id = ?', Date.now(), id);
    if (dispatch) await dispatch({ id, requestId });
  }

  function claim(db, id, requestId) {
    const lease = randomUUID();
    const now = Date.now();
    const lookup = id ? 'AND conversation = ? AND request_id = ?' : '';
    return db.get(`
      UPDATE conversation_turns SET status = 'running', lease = ?, expires = ?
        WHERE number = (SELECT number FROM conversation_turns WHERE (status = 'queued'
                        OR (status = 'running' AND expires <= ?)) ${lookup} ORDER BY number LIMIT 1)
      RETURNING number, question, lease,
        (SELECT course FROM conversations WHERE id = conversation_turns.conversation) AS course
    `, lease, now + (dispatch ? 310_000 : leaseTime), now, ...(id ? [id, requestId] : []));
  }

  const complete = (job, result, status) => use(null, db => db.run(`
    UPDATE conversation_turns SET status = ?, answer = ?, lease = NULL, expires = NULL
     WHERE number = ? AND lease = ?
  `, status, result ? JSON.stringify(result) : null, job.number, job.lease));

  async function work(job, retry) {
    const heartbeat = dispatch ? null : setInterval(() => {
      void use(null, db => db.run('UPDATE conversation_turns SET expires = ? WHERE number = ? AND lease = ?',
        Date.now() + leaseTime, job.number, job.lease)).catch(onError);
    }, leaseTime / 3);
    heartbeat?.unref();
    let result;
    try {
      result = await answer(job.course, job.question);
    } catch (error) {
      onError(error);
      await complete(job, null, retry ? 'queued' : 'error');
      if (retry) throw error;
      return;
    } finally {
      clearInterval(heartbeat);
    }
    await complete(job, result, 'answered');
  }

  let working = false;
  async function drain() {
    if (working) return;
    working = true;
    try {
      for (let job = await use(null, claim); job; job = await use(null, claim)) await work(job, false);
    } catch (error) { onError(error); }
    finally { working = false; }
  }

  return {
    start() {
      const timer = setInterval(drain, 5000);
      timer.unref();
      void drain();
    },
    async process({ id, requestId }, retry) {
      const job = await use(`chat:${id}`, async db => {
        const claimed = await claim(db, id, requestId);
        if (claimed) return claimed;
        const turn = await db.get('SELECT status FROM conversation_turns WHERE conversation = ? AND request_id = ?', id, requestId);
        if (turn?.status === 'running') throw new Error('This answer is already being processed.');
      });
      if (job) await work(job, retry);
    },
    list(email, course) {
      return use(null, async db => (await db.all(`
        SELECT id, title, updated, EXISTS (
          SELECT 1 FROM conversation_turns WHERE conversation = conversations.id AND status IN ${pending}
        ) AS pending FROM conversations WHERE email = ? AND course = ?
         ORDER BY updated DESC, id DESC
      `, email, course)).map(chat => ({ ...chat, pending: Number(chat.pending) })));
    },
    async create(email, course, first) {
      const id = first?.requestId ?? randomUUID();
      const thread = await use(`chat:${id}`, async db => {
        await db.run('INSERT INTO conversations VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING',
          id, email, course, 'New chat', Date.now());
        if (first) await enqueue(db, email, course, id, first.requestId, first.question);
        return read(db, email, course, id);
      });
      if (first && !dispatch) setImmediate(drain);
      return thread;
    },
    read(email, course, id) {
      return use(null, db => read(db, email, course, id));
    },
    async send(email, course, id, requestId, question) {
      const thread = await use(`chat:${id}`, async db => {
        await enqueue(db, email, course, id, requestId, question);
        return read(db, email, course, id);
      });
      if (!dispatch) setImmediate(drain);
      return thread;
    },
  };
}
