import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { courseIds } from './document-library.js';
import { courseStore } from './course-store.js';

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
  await courseStore(database)(`account:${fields[0]}`, async db => {
    const conflict = replace
      ? 'DO UPDATE SET role = excluded.role, courses = excluded.courses, salt = excluded.salt, password_hash = excluded.password_hash'
      : 'DO NOTHING';
    const saved = await db.run(`INSERT INTO course_accounts VALUES (?, ?, ?, ?, ?) ON CONFLICT (email) ${conflict}`, ...fields);
    if (!saved) throw new AccountExists('That account already exists. Use --replace to reset its password or assignments.');
    if (replace) await db.run('DELETE FROM course_sessions WHERE email = ?', fields[0]);
  });
}

export function sessionId(req) {
  const match = req.get('Cookie')?.match(/(?:^|;\s*)incedo_course_session=([a-f0-9]{64})(?=;|$)/);
  return match?.[1];
}

export async function getSession(database, id) {
  if (!id) return null;
  const row = await courseStore(database)(null, db => db.get(`
    SELECT account.email, account.role, account.courses
      FROM course_sessions session JOIN course_accounts account USING (email)
     WHERE session.id = ? AND session.expires_at > ?
  `, sessionDigest(id), Date.now()));
  return row ? publicAccount(row) : null;
}

export async function signIn(database, email, password, previousId) {
  const use = courseStore(database);
  const row = await use(null, db => db.get('SELECT * FROM course_accounts WHERE email = ?', normalizeEmail(email)));
  const candidate = Buffer.from(await hashPassword(password, row?.salt ?? passwordSalt));
  if (!row || !timingSafeEqual(candidate, row.password_hash)) return null;
  const id = randomBytes(32).toString('hex');
  return use(`account:${row.email}`, async db => {
    const current = await db.get('SELECT salt FROM course_accounts WHERE email = ?', row.email);
    if (current?.salt !== row.salt) return null;
    await db.run('DELETE FROM course_sessions WHERE expires_at <= ? OR id = ?', Date.now(), previousId ? sessionDigest(previousId) : '');
    await db.run('INSERT INTO course_sessions VALUES (?, ?, ?)', sessionDigest(id), row.email, Date.now() + sessionLifetime);
    return { id, account: publicAccount(row) };
  });
}

export function signOut(database, id) {
  if (id) return courseStore(database)(null, db => db.run('DELETE FROM course_sessions WHERE id = ?', sessionDigest(id)));
}

export async function bootstrapLocalAccounts(database) {
  const use = courseStore(database);
  if (await use(null, db => db.get('SELECT 1 FROM course_accounts LIMIT 1'))) return;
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
  await use('local:bootstrap', async db => {
    if (!await db.get('SELECT 1 FROM course_accounts LIMIT 1')) {
      for (const account of accounts) await db.run('INSERT INTO course_accounts VALUES (?, ?, ?, ?, ?)', ...account);
    }
  });
  return path;
}

export async function countAccountAttempt(database, scope, maximum) {
  const now = Date.now();
  const attempt = await courseStore(database)(null, db => db.get(`
    INSERT INTO account_attempts (scope, count, expires) VALUES (?, 1, ?)
    ON CONFLICT (scope) DO UPDATE SET
      count = CASE WHEN account_attempts.expires <= ? THEN 1 ELSE account_attempts.count + 1 END,
      expires = CASE WHEN account_attempts.expires <= ? THEN excluded.expires ELSE account_attempts.expires END
    WHERE account_attempts.expires <= ? OR account_attempts.count < ?
    RETURNING count
  `, scope, now + 15 * 60 * 1000, now, now, now, maximum));
  return Boolean(attempt);
}

export function clearAccountAttempts(database, scope) {
  return courseStore(database)(null, db => db.run('DELETE FROM account_attempts WHERE scope = ? OR expires <= ?', scope, Date.now()));
}
