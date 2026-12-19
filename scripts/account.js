import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { database } from '../src/config.js';
import { saveAccount } from '../src/course-access.js';
import { courseIds } from '../src/document-library.js';
import { postgresStore } from '../src/course-store.js';

const [role, email, ...args] = process.argv.slice(2);
const courses = args.filter(argument => argument !== '--replace');
if (!email || !['learner', 'owner'].includes(role) || courses.some(course => !courseIds.includes(course))) {
  console.error('Usage: npm run account -- <learner|owner> <email> [human-edge data-paradox digital-age] [--replace]');
  process.exitCode = 1;
} else {
  const password = randomBytes(18).toString('base64url');
  try {
    const connection = process.env.DATABASE_URL || process.env.POSTGRES_URL;
    if (!connection) await mkdir(dirname(database), { recursive: true });
    await saveAccount(connection ? postgresStore(connection) : database,
      { role, email, password, courses: courses.length ? courses : courseIds },
      { replace: args.includes('--replace') });
    console.log(`Email: ${email}\nPassword: ${password}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
