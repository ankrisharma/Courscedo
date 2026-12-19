import { createHash, randomUUID } from 'node:crypto';
import { win32 } from 'node:path';
import { del, get, head } from '@vercel/blob';
import { generateClientTokenFromReadWriteToken } from '@vercel/blob/client';
import { countAccountAttempt } from './course-access.js';
import { maxDocumentBytes } from './document-library.js';
import { HttpError } from './document-tests.js';
import { contentSecurityPolicy } from './http-policy.js';

const directory = ({ owner, course }) =>
  `pending/${course}/${createHash('sha256').update(owner.email).digest('hex')}/`;
const uploadId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const withinLimit = size => Number.isSafeInteger(size) && size >= 0 && size < maxDocumentBytes;

export function vercelUploads(database) {
  return {
    contentSecurityPolicy: `${contentSecurityPolicy}; connect-src 'self' https://vercel.com https://*.blob.vercel-storage.com`,
    async token(req, ownerScope) {
      const { size } = req.body ?? {};
      if (!withinLimit(size)) throw new HttpError(413, 'Choose documents under 12 MiB total.');
      if (!await countAccountAttempt(database, `upload:${ownerScope.owner.email}`, 50)) {
        throw new HttpError(429, 'Too many upload attempts. Try again in 15 minutes.');
      }
      const pathname = directory(ownerScope) + randomUUID();
      const token = await generateClientTokenFromReadWriteToken({
        pathname, maximumSizeInBytes: Math.max(size, 1), validUntil: Date.now() + 10 * 60 * 1000, ttlDays: 1,
      });
      return { pathname, token };
    },
    async finish(body, ownerScope, save) {
      const { files } = body ?? {};
      const prefix = directory(ownerScope);
      if (!Array.isArray(files) || !files.length || files.length > 5 || files.some(file =>
        typeof file?.filename !== 'string' || !file.filename.trim() || file.filename.length > 255 ||
        win32.basename(file.filename) !== file.filename || typeof file.pathname !== 'string' ||
        !file.pathname.startsWith(prefix) || !uploadId.test(file.pathname.slice(prefix.length))) ||
        new Set(files.map(file => file.pathname)).size !== files.length ||
        new Set(files.map(file => file.filename)).size !== files.length) {
        throw new HttpError(422, 'Choose up to five files with distinct names from this upload.');
      }
      const signal = AbortSignal.timeout(40_000);
      const metadata = await Promise.all(files.map(file => head(file.pathname, { abortSignal: signal })));
      if (metadata.reduce((total, file) => total + file.size, 0) >= maxDocumentBytes) {
        throw new HttpError(413, 'Choose documents under 12 MiB total.');
      }
      const uploads = await Promise.all(files.map(async ({ filename, pathname }) => {
        const blob = await get(pathname, { access: 'private', useCache: false, abortSignal: signal });
        if (blob?.statusCode !== 200) throw new HttpError(404, 'An uploaded file is no longer available. Upload it again.');
        return { filename, bytes: Buffer.from(await new Response(blob.stream).arrayBuffer()) };
      }));
      await save(uploads);
      await del(files.map(file => file.pathname), { abortSignal: AbortSignal.timeout(5000) })
        .catch(() => console.warn('Temporary upload cleanup deferred to Blob expiration.'));
    },
  };
}
