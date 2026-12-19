import WordExtractor from 'word-extractor';
import spreadsheets from 'node-xlsx';
import yauzl from 'yauzl';

const wordFormats = new Set(['.doc', '.docx']);
const sheetFormats = new Set(['.xls', '.xlsx', '.xlsm', '.xlsb', '.ods', '.csv', '.tsv']);
const lineJsonFormats = new Set(['.jsonl', '.ndjson']);
const zipSignature = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const maxExpandedBytes = 48 * 1024 * 1024;

function checkArchive(bytes) {
  if (!bytes.subarray(0, 4).equals(zipSignature)) return;
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true }, (error, zip) => {
      if (error) return reject(error);
      let expandedSize = 0;
      zip.once('error', error => { zip.close(); reject(error); });
      zip.once('end', () => { zip.close(); resolve(); });
      zip.on('entry', entry => {
        expandedSize += entry.uncompressedSize;
        if (expandedSize > maxExpandedBytes) {
          zip.close();
          reject(new Error('The expanded document exceeds the processing limit.'));
        } else {
          zip.readEntry();
        }
      });
      zip.readEntry();
    });
  });
}

export function decodeText(bytes) {
  const bom = bytes.length >= 2 ? bytes.readUInt16BE(0) : 0;
  const encoding = bom === 0xfffe ? 'utf-16le' : bom === 0xfeff ? 'utf-16be' : 'utf-8';
  try {
    const decoded = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    if (!/[\x00-\x08\x0b\x0e-\x1f\x7f]/u.test(decoded)) return decoded;
  } catch {
    // Binary files and non-Unicode encodings cannot be indexed as text.
  }
  throw new Error('No readable Unicode text found. Convert the file to a supported document or UTF-8 text.');
}

function passage(locator, text) {
  return { locator, page: null, text: text.trim().replace(/\s+/gu, ' ') };
}

function jsonRecord(value, locator) {
  if (typeof value === 'string') return passage(locator, value);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return passage(locator, JSON.stringify(value));
  return passage(locator, Object.entries(value).map(([key, item]) =>
    `${key}: ${typeof item === 'string' ? item : JSON.stringify(item)}`).join(' | '));
}

export function jsonPassages(value) {
  return (Array.isArray(value) ? value : [value]).map((record, index) => jsonRecord(record, `record-${index + 1}`));
}

function sheetPassages(bytes, extension) {
  const delimited = extension === '.csv' || extension === '.tsv';
  const firstRows = [];
  const input = delimited ? Buffer.from(`\uFEFF${decodeText(bytes)}`, 'utf8') : bytes;
  const workbook = spreadsheets.parse(input, {
    ...(delimited ? { FS: extension === '.csv' ? ',' : '\t', raw: true } : {}),
    blankrows: true, cellFormula: false, cellHTML: false,
    range(sheet) {
      const ref = sheet['!ref'];
      const match = ref?.match(/^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/i);
      const [, startColumn, startRow = '1', endColumn = startColumn, endRow = startRow] = match ?? [];
      const columnNumber = letters => [...letters].reduce((n, letter) => n * 26 + letter.toUpperCase().charCodeAt(0) - 64, 0);
      if (match && (Number(endRow) - Number(startRow) + 1) *
          (columnNumber(endColumn) - columnNumber(startColumn) + 1) > 2_000_000) {
        throw new Error('The worksheet is too large to extract.');
      }
      firstRows.push(Number(startRow));
      return ref;
    },
  });
  return workbook.flatMap(({ name, data }, sheetIndex) => {
    const first = data.findIndex(row => row.some(cell => String(cell ?? '').trim()));
    if (first < 0) return [];
    const headers = data[first];
    return data.flatMap((row, index) => {
      const fields = row.flatMap((cell, column) => {
        if (!String(cell ?? '').trim()) return [];
        const heading = index === first ? '' : String(headers[column] ?? '').trim();
        return [heading ? `${heading}: ${cell}` : String(cell)];
      });
      return fields.length ? [passage(`${name}!row-${firstRows[sheetIndex] + index}`, fields.join(' | '))] : [];
    });
  });
}

export async function extractOtherPassages(extension, bytes) {
  if (wordFormats.has(extension)) {
    await checkArchive(bytes);
    const document = await new WordExtractor().extract(bytes);
    return document.getBody().split(/\r?\n/u).map((text, i) => passage(`paragraph-${i + 1}`, text));
  }
  if (sheetFormats.has(extension)) {
    await checkArchive(bytes);
    return sheetPassages(bytes, extension);
  }
  const text = decodeText(bytes);
  if (lineJsonFormats.has(extension)) {
    return text.split(/\r?\n/u).flatMap((line, index) => {
      if (!line.trim()) return [];
      const record = JSON.parse(line);
      if (typeof record?.id === 'string' && record.id.trim() && typeof record.lecture_title === 'string' &&
          typeof record.text === 'string' && record.text.trim()) {
        const title = typeof record.heading === 'string' && record.heading.trim() ? record.heading : record.lecture_title;
        return [passage(record.id, `${title}\n${record.text}`)];
      }
      return [jsonRecord(record, `line-${index + 1}`)];
    });
  }
  const blocks = text.split(/(?:\r?\n)[\t ]*(?:\r?\n)+/u);
  if (extension !== '.md' && extension !== '.markdown') {
    return blocks.map((part, index) => passage(`section-${index + 1}`, part));
  }
  let contents = false;
  return blocks.flatMap((part, index) => {
    const block = part.trim();
    if (/^#{1,6}\s+contents\s*$/iu.test(block)) contents = true;
    else if (/^#{1,6}\s+/u.test(block)) contents = false;
    if (contents || /^#{1,6}[^\r\n]*$/u.test(block) || /^\[[^\r\n]+\]\(https?:\/\/[^\s]+\)$/u.test(block)) return [];
    return [passage(`section-${index + 1}`, block)];
  });
}
