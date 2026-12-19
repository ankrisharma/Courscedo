import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { courseIds, withLibrary } from './document-library.js';

export const sessionCookie = 'incedo_course_session';
export const sessionLifetime = 12 * 60 * 60 * 1000;
const derive = promisify(scrypt);
const passwordSalt = '00000000000000000000000000000000';
const hashPassword = (password, salt) => derive(password, salt, 64, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 });
const sessionDigest = value => createHash('sha256').update(value).digest('hex');
const normalizeEmail = email => email.trim().toLowerCase();
export const validEmail = email => typeof email === 'string' && email.length <= 254 &&
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizeEmail(email));

export class AccountExists extends Error {}

function accountDb(database, operation) {
  return withLibrary(database, db => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS course_accounts (
        email TEXT PRIMARY KEY, role TEXT NOT NULL CHECK (role IN ('owner', 'learner')),
        courses TEXT NOT NULL, salt TEXT NOT NULL, password_hash BLOB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS course_sessions (
        id TEXT PRIMARY KEY, email TEXT NOT NULL REFERENCES course_accounts(email) ON DELETE CASCADE, expires_at INTEGER NOT NULL
      );
    `);
    return operation(db);
  });
}

function publicAccount(row) {
  return { email: row.email, role: row.role, courses: JSON.parse(row.courses) };
}

async function prepareAccount({ email, password, role, courses }) {
  if (!validEmail(email) ||
      typeof password !== 'string' || password.length < 12 || password.length > 256 ||
      !['owner', 'learner'].includes(role) || !Array.isArray(courses) || !courses.length ||
      courses.some(course => !courseIds.includes(course))) throw new Error('Invalid course account configuration.');
  const address = normalizeEmail(email);
  const salt = randomBytes(16).toString('hex');
  const hash = Buffer.from(await hashPassword(password, salt));
  return [address, role, JSON.stringify([...new Set(courses)]), salt, hash];
}

export async function saveAccount(database, account, { replace = false } = {}) {
  const fields = await prepareAccount(account);
  accountDb(database, db => {
    db.exec('BEGIN IMMEDIATE');
    const conflict = replace
      ? 'DO UPDATE SET role = excluded.role, courses = excluded.courses, salt = excluded.salt, password_hash = excluded.password_hash'
      : 'DO NOTHING';
    const saved = db.prepare(`INSERT INTO course_accounts VALUES (?, ?, ?, ?, ?) ON CONFLICT (email) ${conflict}`).run(...fields);
    if (!saved.changes) throw new AccountExists('That account already exists. Use --replace to reset its password or assignments.');
    if (replace) db.prepare('DELETE FROM course_sessions WHERE email = ?').run(fields[0]);
    db.exec('COMMIT');
  });
}

export function sessionId(req) {
  const match = req.get('Cookie')?.match(/(?:^|;\s*)incedo_course_session=([a-f0-9]{64})(?=;|$)/);
  return match?.[1];
}

export function getSession(database, id) {
  if (!id) return null;
  const row = accountDb(database, db => db.prepare(`
    SELECT account.email, account.role, account.courses
      FROM course_sessions session JOIN course_accounts account USING (email)
     WHERE session.id = ? AND session.expires_at > ?
  `).get(sessionDigest(id), Date.now()));
  return row ? publicAccount(row) : null;
}

export async function signIn(database, email, password, previousId) {
  const row = accountDb(database, db => db.prepare('SELECT * FROM course_accounts WHERE email = ?').get(normalizeEmail(email)));
  const candidate = Buffer.from(await hashPassword(password, row?.salt ?? passwordSalt));
  if (!row || !timingSafeEqual(candidate, row.password_hash)) return null;
  const id = randomBytes(32).toString('hex');
  return accountDb(database, db => {
    db.exec('BEGIN IMMEDIATE');
    const current = db.prepare('SELECT salt FROM course_accounts WHERE email = ?').get(row.email);
    if (current?.salt !== row.salt) {
      db.exec('COMMIT');
      return null;
    }
    db.prepare('DELETE FROM course_sessions WHERE expires_at <= ? OR id = ?')
      .run(Date.now(), previousId ? sessionDigest(previousId) : '');
    db.prepare('INSERT INTO course_sessions VALUES (?, ?, ?)').run(sessionDigest(id), row.email, Date.now() + sessionLifetime);
    db.exec('COMMIT');
    return { id, account: publicAccount(row) };
  });
}

export function signOut(database, id) {
  if (id) accountDb(database, db => db.prepare('DELETE FROM course_sessions WHERE id = ?').run(sessionDigest(id)));
}

export async function bootstrapLocalAccounts(database) {
  if (accountDb(database, db => db.prepare('SELECT 1 FROM course_accounts LIMIT 1').get())) return;
  const path = join(process.env.LOCALAPPDATA || homedir(), 'IncedoCourseAssistant', 'sign-in.txt');
  const credentials = ['owner', 'learner'].map(role =>
    `${role}@incedo.local ${randomBytes(18).toString('base64url')}`).join('\n') + '\n';
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    await writeFile(path, credentials, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const lines = (await readFile(path, 'utf8')).trim().split(/\r?\n/);
  const accounts = [];
  for (const role of ['owner', 'learner']) {
    const email = `${role}@incedo.local`;
    const password = lines.find(line => line.startsWith(`${email} `))?.slice(email.length + 1);
    accounts.push(await prepareAccount({ email, password, role, courses: courseIds }));
  }
  accountDb(database, db => {
    db.exec('BEGIN IMMEDIATE');
    if (!db.prepare('SELECT 1 FROM course_accounts LIMIT 1').get()) {
      const insert = db.prepare('INSERT INTO course_accounts VALUES (?, ?, ?, ?, ?)');
      for (const account of accounts) insert.run(...account);
    }
    db.exec('COMMIT');
  });
  return path;
}
