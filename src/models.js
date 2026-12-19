import { createWriteStream } from 'node:fs';
import { access, mkdir, rename, rm } from 'node:fs/promises';
import { availableParallelism, homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import ort from 'onnxruntime-node';
import { Tokenizer } from 'tokenizers';

const miniLM = 'sentence-transformers/all-MiniLM-L6-v2';
const miniRevision = '1110a243fdf4706b3f48f1d95db1a4f5529b4d41';
const qwen = 'xiaoyao9184/Qwen2.5-0.5B-Instruct-onnx-genai';
const qwenRevision = '455ccdae478e4149475923256cc27bfa6f775b02';
const qwenFolder = 'cpu_and_mobile/cpu-int4-rtn-block-32-acc-level-4';
const reranker = 'cross-encoder/ms-marco-MiniLM-L6-v2';
const rerankerRevision = '233902d25c440f23af6f7d6e94d2946bac0bee0a';
const hosted = process.env.VERCEL === '1';
const gatewayModel = process.env.COURSCEDO_SELECTOR_MODEL;
const options = { executionProviders: ['cpu'], intraOpNumThreads: hosted ? 1 : Math.min(4, availableParallelism()) };
const noLimits = { padding: false, truncation: false };
export const modelVersions = { embedding_model: `${miniLM}@${miniRevision}`,
  selector_model: hosted ? gatewayModel || `${reranker}@${rerankerRevision}` : `${qwen}@${qwenRevision}` };
export const indexFormat = `${miniLM}@${miniRevision}:mean-l2-f32:chunks-v1`;
export const dimensions = 384;

async function modelDirectory(repo, revision, files) {
  const cache = process.env.HF_HUB_CACHE || join(process.env.HF_HOME ||
    (hosted ? '/tmp/courscedo-huggingface' : join(homedir(), '.cache', 'huggingface')), 'hub');
  const root = join(cache, `models--${repo.replace('/', '--')}`, 'snapshots', revision);
  for (const file of files) {
    const target = join(root, file);
    if (await access(target).then(() => true, () => false)) continue;
    const url = `https://huggingface.co/${repo}/resolve/${revision}/${file}`;
    let response;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
        if (response.status !== 429 && response.status < 500 || attempt === 2) break;
        await response.body?.cancel();
      } catch (error) {
        if (attempt === 2 || !['TimeoutError', 'TypeError'].includes(error.name)) throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 500 * 2 ** attempt));
    }
    if (!response.ok || !response.body) throw new Error(`Could not download model file ${file} (HTTP ${response.status})`);
    await mkdir(dirname(target), { recursive: true });
    const pending = `${target}.${randomUUID()}.part`;
    try {
      await pipeline(Readable.fromWeb(response.body), createWriteStream(pending, { flags: 'wx' }));
      await rename(pending, target);
    } finally {
      await rm(pending, { force: true });
    }
  }
  return root;
}

function lazy(load) {
  let pending;
  return () => pending ??= load().catch(error => {
    pending = undefined;
    throw error;
  });
}

async function loadBert(repo, revision) {
  const root = await modelDirectory(repo, revision, ['tokenizer.json', 'onnx/model.onnx']);
  return {
    tokenizer: Tokenizer.fromFile(join(root, 'tokenizer.json')),
    session: await ort.InferenceSession.create(join(root, 'onnx', 'model.onnx'), options),
  };
}

const embeddingModel = lazy(() => loadBert(miniLM, miniRevision));
const hostedReranker = lazy(() => loadBert(reranker, rerankerRevision));

const selectorModel = lazy(async () => {
  const files = ['tokenizer.json', 'model.onnx', 'model.onnx.data'].map(name => `${qwenFolder}/${name}`);
  const root = join(await modelDirectory(qwen, qwenRevision, files), qwenFolder);
  return {
    tokenizer: Tokenizer.fromFile(join(root, 'tokenizer.json')),
    session: await ort.InferenceSession.create(join(root, 'model.onnx'), options),
  };
});

export function normalizeVector(vector) {
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) || 1;
  return Float32Array.from(vector, value => value / norm);
}

export async function splitText(text, { size = 220, overlap = 20 } = {}) {
  const { tokenizer } = await embeddingModel();
  const count = value => tokenizer.encode(value, { ...noLimits, addSpecialTokens: false }).length;
  if (count(text) <= size) return [text];
  const characters = Array.from(text);
  const slice = (start, end) => characters.slice(start, end).join('');
  const chunks = [];
  let start = 0;
  while (start < characters.length) {
    let low = start + 1;
    let high = Math.min(characters.length, start + size * 32);
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (count(slice(start, middle)) <= size) low = middle;
      else high = middle - 1;
    }
    let end = low;
    const wordBoundary = slice(start, end).match(/\s+\S*$/u);
    if (end < characters.length && wordBoundary && wordBoundary.index > (end - start) / 2) {
      end = start + Array.from(slice(start, end).slice(0, wordBoundary.index)).length;
    }
    chunks.push(slice(start, end).trim());
    if (end === characters.length) break;
    let next = end;
    while (overlap && next > start + 1 && count(slice(next - 1, end)) <= overlap) next--;
    start = next;
  }
  return chunks;
}

const integerTensor = (values, dims) => new ort.Tensor('int64', BigInt64Array.from(values, BigInt), dims);

function bertFeeds(session, batch) {
  const dims = [batch.length, batch[0].length];
  const tensor = field => integerTensor(batch.flatMap(item => Array.from(item[field])), dims);
  const feeds = { input_ids: tensor('ids'), attention_mask: tensor('attentionMask') };
  if (session.inputNames.includes('token_type_ids')) feeds.token_type_ids = tensor('typeIds');
  return feeds;
}

export async function embed(texts) {
  if (!texts.length) return [];
  const { tokenizer, session } = await embeddingModel();
  const vectors = [];
  for (let start = 0; start < texts.length; start += 32) {
    const batch = tokenizer.encodeBatch(texts.slice(start, start + 32), {
      truncation: false, padding: { padId: 0, padToken: '[PAD]' },
    });
    const width = batch[0].length;
    if (width > 256) throw new Error('Embedding input exceeds 256 tokens');
    const feeds = bertFeeds(session, batch);
    const { last_hidden_state: hidden } = await session.run(feeds);
    try {
      const data = hidden.data;
      for (let row = 0; row < batch.length; row++) {
        const mean = new Float64Array(dimensions);
        const mask = batch[row].attentionMask;
        for (let token = 0; token < width; token++) {
          if (!mask[token]) continue;
          const offset = (row * width + token) * dimensions;
          for (let column = 0; column < dimensions; column++) mean[column] += data[offset + column];
        }
        vectors.push(normalizeVector(mean));
      }
    } finally {
      hidden.dispose();
    }
  }
  return vectors;
}

async function generate(prompt, trace, choices) {
  const { tokenizer, session } = await selectorModel();
  const ids = tokenizer.encode(prompt, { ...noLimits, addSpecialTokens: false }).ids;
  const usedIds = new Set(ids);
  const cacheNames = session.inputNames.filter(name => name.startsWith('past_key_values.'));
  let caches = cacheNames.map(() => new ort.Tensor('float32', new Float32Array(), [1, 2, 0, 64]));
  const generated = [];
  const choiceIds = choices?.map(choice => tokenizer.encode(String(choice), { ...noLimits, addSpecialTokens: false }).ids[0]);
  if (trace) trace.input_tokens += ids.length;
  try {
    for (let step = 0; step < 8; step++) {
      const input = step === 0 ? ids : [generated.at(-1)];
      const total = ids.length + step;
      const feeds = {
        input_ids: integerTensor(input, [1, input.length]),
        attention_mask: integerTensor(new Uint8Array(total).fill(1), [1, total]),
      };
      cacheNames.forEach((name, i) => { feeds[name] = caches[i]; });
      const output = await session.run(feeds);
      caches.forEach(tensor => tensor.dispose());
      caches = cacheNames.map(name => output[name.replace('past_key_values.', 'present.')]);
      const { logits } = output;
      const scores = logits.data;
      const vocabulary = logits.dims.at(-1);
      const offset = scores.length - vocabulary;
      if (choiceIds) {
        const best = choiceIds.reduce((winner, id) => scores[offset + id] > scores[offset + winner] ? id : winner);
        logits.dispose();
        if (trace) trace.output_tokens++;
        return String(choices[choiceIds.indexOf(best)]);
      }
      let winner = 0;
      let highest = -Infinity;
      for (let id = 0; id < vocabulary; id++) {
        let score = scores[offset + id];
        if (usedIds.has(id)) score = score < 0 ? score * 1.1 : score / 1.1;
        if (score > highest) { highest = score; winner = id; }
      }
      logits.dispose();
      generated.push(winner);
      usedIds.add(winner);
      if (winner === 151645 || winner === 151643) break;
    }
    if (trace) trace.output_tokens += generated.length;
    return tokenizer.decode(Uint32Array.from(generated)).trim();
  } finally {
    caches.forEach(tensor => tensor.dispose());
  }
}

let selectionQueue = Promise.resolve();
function promptValue(value) {
  return JSON.stringify(value).replace(/[<\u007f-\uffff]/g, character =>
    `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function promptObject(object) {
  return `{${Object.entries(object).map(([key, value]) => `${promptValue(key)}: ${promptValue(value)}`).join(', ')}}`;
}

async function hostedChoice(system, payload, trace) {
  const { getVercelOidcToken } = await import('@vercel/oidc');
  const token = process.env.AI_GATEWAY_API_KEY || await getVercelOidcToken();
  const response = await fetch('https://ai-gateway.vercel.sh/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: gatewayModel,
      messages: [{ role: 'system', content: system }, { role: 'user', content: payload }],
      max_completion_tokens: 512,
      ...(gatewayModel === 'openai/gpt-oss-20b' && { reasoning_effort: 'low' }),
    }),
    signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok) throw new Error(`AI Gateway returned HTTP ${response.status}.`);
  const result = await response.json();
  if (trace) {
    trace.input_tokens += result.usage?.prompt_tokens ?? 0;
    trace.output_tokens += result.usage?.completion_tokens ?? 0;
  }
  return result.choices?.[0]?.message?.content?.trim() ?? '';
}

async function rankPassages(question, passages, trace) {
  if (!passages.length) return null;
  const { tokenizer, session } = await hostedReranker();
  const batch = tokenizer.encodeBatch(passages.map(({ text }) => [question, text]), {
    padding: { padId: 0, padToken: '[PAD]' }, truncation: { maxLength: 512 },
  });
  const { logits } = await session.run(bertFeeds(session, batch));
  try {
    if (trace) trace.input_tokens += batch.reduce((total, item) =>
      total + item.attentionMask.reduce((sum, token) => sum + token, 0), 0);
    const scores = Array.from(logits.data);
    const best = Math.max(...scores);
    return best >= 0 ? scores.indexOf(best) : null;
  } finally {
    logits.dispose();
  }
}

export function chooseEvidence(question, passages, system, trace, { numberedOnly = false } = {}) {
  if (hosted && !gatewayModel) return rankPassages(question, passages, trace);
  const evidence = passages.map(({ status, version, text }, i) => ({ number: i + 1, status, version, text }));
  const payload = `{"question": ${promptValue(question)}, "passages": [${evidence.map(promptObject).join(', ')}]}`;
  const prompt = `<|im_start|>system\n${system}<|im_end|>\n<|im_start|>user\n${payload}<|im_end|>\n<|im_start|>assistant\n`;
  const choice = selectionQueue.then(async () => {
    const choices = numberedOnly ? Array.from({ length: passages.length + 1 }, (_, index) => index) : undefined;
    const output = await (hosted ? hostedChoice(system, payload, trace) : generate(prompt, trace, choices));
    if (output === 'NONE' || (numberedOnly && output === '0')) return null;
    if (!/^[1-9][0-9]*(?:\s*,\s*[1-9][0-9]*)*$/.test(output)) {
      if (trace) trace.invalid_model_outputs++;
      return null;
    }
    const numbers = output.split(',').map(Number);
    if (numbers.some(number => number > passages.length)) {
      if (trace) trace.invalid_model_outputs++;
      return null;
    }
    return numbers[0] - 1;
  });
  selectionQueue = choice.catch(() => {});
  return choice;
}
