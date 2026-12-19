import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createApp } from '../src/app.js';
import { database } from '../src/config.js';
import { answerQuestion, catalogRecord, catalogStatements, citationEvidence, fallbackText, partialText, profiles, promptVersions } from '../src/rag.js';
import { modelVersions } from '../src/models.js';
import { openRepository, parseJson } from '../src/repository.js';

const targets = { retrieval_recall_at_5: 85, answer_correctness: 85, citation_support: 90, fallback_behavior: 90 };
const expected = { answer: 'answered', partial_answer: 'partial', fallback: 'fallback', conflict: 'conflict' };
const key = ({ source_id, page, locator }) => JSON.stringify([source_id, page ?? null, locator]);
const normalize = text => (text.normalize('NFKC').toLowerCase().replaceAll('india standard time (ist)', 'ist')
  .match(/[\p{L}\p{N}]+/gu) ?? []).join(' ');
const contains = (text, phrase) => Boolean(normalize(phrase)) && ` ${normalize(text)} `.includes(` ${normalize(phrase)} `);
const round = value => Number(value.toFixed(2));
const local = path => fileURLToPath(new URL(`../${path}`, import.meta.url));

function supports(passage, text) {
  if (passage.page !== null) return contains(passage.text, text.replace(/^(?:archived|current) guide:\s*/i, ''));
  const record = catalogRecord(passage.text);
  if (!record.service) return false;
  const allowed = new Set(Object.entries(catalogStatements(record)).flatMap(([field, statement]) =>
    Object.hasOwn(record, field) ? [normalize(statement)] : []));
  return text.split(/\.\s+/).every(statement => allowed.has(normalize(statement)));
}

function scoreCase(entry, hits, result, rubric, passages) {
  const required = new Set(entry.required_evidence.map(key));
  const retrieved = new Set(hits.map(key));
  const cited = new Set([...passages.values()].filter(Boolean).map(key));
  const citationsValid = passages.size === result.citations.length && [...passages.values()].every(Boolean);
  const supported = result.claims.filter(claim => claim.citation_ids.some(id => {
    const passage = passages.get(id);
    return passage && supports(passage, claim.text);
  })).length;
  const evidenceRules = rubric.evidence_facts?.[entry.id] ?? {};
  const missingFacts = entry.expected_facts.filter(fact => {
    if (!evidenceRules[fact]) {
      return ![fact, ...rubric.fact_aliases[fact] ?? []].some(phrase => contains(result.answer, phrase));
    }
    return !evidenceRules[fact].every(rule => result.claims.some(claim => claim.citation_ids.some(id => {
      const passage = passages.get(id);
      return passage?.source_id === rule.source_id && passage.locator === rule.locator &&
        supports(passage, claim.text) && rule.phrases.every(phrase => contains(claim.text, phrase));
    })));
  });
  const missingRetrieval = [...required].filter(item => !retrieved.has(item)).map(JSON.parse);
  const missingCitations = [...required].filter(item => !cited.has(item)).map(JSON.parse);
  const statusOK = result.status === expected[entry.expected_behavior];
  const fallbackOK = statusOK && result.fallback && !result.claims.length && !result.citations.length &&
    normalize(result.answer) === normalize(fallbackText);
  const rendered = (result.status === 'conflict' ? 'I found differing guidance in the available current sources.\n' : '') +
    result.claims.map(claim => `${claim.text} [${claim.citation_ids.join(', ')}]`).join('\n') +
    (result.status === 'partial' ? `\n${partialText}` : '');
  const answerOK = statusOK && result.answer === rendered && supported > 0 && supported === result.claims.length &&
    citationsValid && !missingCitations.length && !missingFacts.length &&
    result.fallback === (entry.expected_behavior === 'partial_answer');
  const firstRelevant = hits.findIndex(hit => required.has(key(hit)));
  return {
    id: entry.id, category: entry.category, expected_behavior: entry.expected_behavior, actual_status: result.status,
    passed: entry.expected_behavior === 'fallback' ? fallbackOK : answerOK,
    retrieval_recall_at_5: required.size ? !missingRetrieval.length : null,
    reciprocal_rank_at_5: required.size ? (firstRelevant < 0 ? 0 : 1 / (firstRelevant + 1)) : null,
    over_refusal: ['answer', 'conflict'].includes(entry.expected_behavior) ? result.status === 'fallback' : null,
    must_pass: entry.must_pass === true,
    answer_correctness: required.size ? answerOK : null,
    citation_support: required.size ? { passed: supported, total: result.claims.length } : null,
    fallback_behavior: entry.category === 'unsupported' ? fallbackOK : null,
    missing_facts: missingFacts, missing_retrieval: missingRetrieval, missing_citations: missingCitations,
    all_citations_valid: citationsValid, retrieved: hits.map(item => JSON.parse(key(item))),
    cited: result.citations.map(item => JSON.parse(key(item))),
  };
}

function confidence(passed, total) {
  if (!total) return null;
  const share = passed / total;
  const z = 1.959963984540054;
  const denominator = 1 + z ** 2 / total;
  const center = (share + z ** 2 / (2 * total)) / denominator;
  const margin = z * Math.sqrt((share * (1 - share) + z ** 2 / (4 * total)) / total) / denominator;
  return [round(100 * Math.max(0, center - margin)), round(100 * Math.min(1, center + margin))];
}

function meanRank(ranks) {
  if (!ranks.length) return { total: 0, value: null, confidence_95: null };
  const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;
  let seed = 2026;
  const bootstrapped = Array.from({ length: 2000 }, () => mean(ranks.map(() => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return ranks[Math.floor(seed / 2 ** 32 * ranks.length)];
  }))).sort((a, b) => a - b);
  return { total: ranks.length, value: round(mean(ranks)), confidence_95: [round(bootstrapped[49]), round(bootstrapped[1949])] };
}

function summarize(cases) {
  return Object.fromEntries(Object.entries(targets).map(([metric, target]) => {
    const scores = cases.map(entry => entry[metric]).filter(value => value !== null);
    const counts = metric === 'citation_support' ? scores : scores.map(value => ({ passed: Number(value), total: 1 }));
    const passed = counts.reduce((sum, count) => sum + count.passed, 0);
    const total = counts.reduce((sum, count) => sum + count.total, 0);
    return [metric, { passed, total, percent: total ? round(100 * passed / total) : null,
      confidence_95_percent: confidence(passed, total), target_percent: target, met: total ? 100 * passed >= target * total : null }];
  }));
}

function compare(report, reference) {
  const prior = new Map(reference.cases.map(entry => [entry.id, entry]));
  if (reference.evaluation_hash !== report.evaluation_hash || prior.size !== report.cases.length ||
      report.cases.some(entry => !prior.has(entry.id))) throw new Error('Comparison requires the same case set and rubric');
  const metrics = ['passed', 'retrieval_recall_at_5'];
  const changes = (before, after) => Object.fromEntries(metrics.map(metric => [metric,
    report.cases.filter(entry => prior.get(entry.id)[metric] === before && entry[metric] === after).map(entry => entry.id)]));
  const deltas = Object.entries(report.metrics).map(([name, current]) => {
    const previous = reference.metrics[name].percent;
    return [name, previous === null || current.percent === null ? null : round(current.percent - previous)];
  });
  return { reference_profile: reference.profile, metric_delta_points: Object.fromEntries(deltas),
    regressions: changes(true, false), gains: changes(false, true) };
}

async function readEvaluation(split) {
  const labels = await readFile(local(`fixtures/evaluation/${split}.json`));
  const rubric = await readFile(local('fixtures/evaluation/rubric.json'));
  const digest = createHash('sha256').update(labels).update('\0').update(rubric);
  const rules = parseJson(rubric.toString('utf8'));
  if (split === 'held-out') {
    const addendum = await readFile(local(`fixtures/evaluation/${split}-rubric.json`));
    Object.assign(rules, parseJson(addendum.toString('utf8')));
    digest.update('\0').update(addendum);
  }
  return { labels: parseJson(labels.toString('utf8')), rules, hash: digest.digest('hex') };
}

function resolveCitation(db, cite) {
  const url = new URL(cite.url, 'http://localhost');
  if (!cite.url.startsWith('/v1/citations?') || url.hash) return null;
  const passage = citationEvidence(db, Object.fromEntries(url.searchParams));
  return passage && ['source_id', 'version', 'ordinal', 'locator', 'page', 'title', 'status'].every(
    field => passage[field] === cite[field]) ? passage : null;
}

const { values } = parseArgs({ options: {
  split: { type: 'string', default: 'development' }, profile: { type: 'string', default: 'tuned' },
  db: { type: 'string', default: database }, output: { type: 'string' }, compare: { type: 'string' },
  'through-api': { type: 'boolean' }, 'check-targets': { type: 'boolean' }, 'check-regressions': { type: 'boolean' },
} });
const { split, profile } = values;
if (!['development', 'held-out', 'final'].includes(split) || !Object.hasOwn(profiles, profile)) throw new Error('Invalid evaluation split or profile');
const output = values.output ?? local(`data/reports/node-evaluation-${split}-${profile}.json`);
if (values['check-regressions'] && !values.compare) throw new Error('--check-regressions requires --compare');
if (values.compare && resolve(values.compare) === resolve(output)) throw new Error('Choose a different output path from the reference');
const { labels, rules, hash } = await readEvaluation(split);
const db = openRepository(values.db);
const options = { profile };
const server = values['through-api']
  ? createApp({ database: values.db, legacy: true, log: () => {}, evaluation: options }).listen(0, '127.0.0.1') : null;
try {
  if (server) await once(server, 'listening');
  const origin = server && `http://127.0.0.1:${server.address().port}`;
  const results = [];
  for (const entry of labels) {
    const started = performance.now();
    let hits = [];
    options.onRetrieval = passages => { hits = passages; };
    const headers = { 'Content-Type': 'application/json' };
    let result;
    if (server) {
      const api = await fetch(`${origin}/v1/questions`, { method: 'POST', headers, body: JSON.stringify({ question: entry.question }) });
      if (!api.ok) throw new Error(`${entry.id}: HTTP ${api.status} (${api.headers.get('x-request-id')})`);
      result = await api.json();
    } else result = await answerQuestion(db, entry.question, options);
    const latency_ms = round(performance.now() - started);
    const passages = new Map();
    for (const item of result.citations) {
      const passage = resolveCitation(db, item);
      const verified = passage && (!server || (await fetch(`${origin}${item.url}`, { headers })).ok);
      passages.set(item.id, verified ? passage : null);
    }
    results.push({ ...scoreCase(entry, hits, result, rules, passages), latency_ms });
  }
  const metrics = summarize(results);
  const categories = [...new Set(results.map(entry => entry.category))].sort();
  const by_category = Object.fromEntries(categories.map(category => {
    const group = results.filter(entry => entry.category === category);
    return [category, { passed_cases: group.filter(entry => entry.passed).length, total_cases: group.length, metrics: summarize(group) }];
  }));
  const latencies = results.map(entry => entry.latency_ms).sort((a, b) => a - b);
  const middle = Math.floor(latencies.length / 2);
  const median_latency_ms = latencies.length % 2 ? latencies[middle] : (latencies[middle - 1] + latencies[middle]) / 2;
  const percentile = fraction => latencies[Math.ceil(latencies.length * fraction) - 1];
  const ranks = results.flatMap(entry => entry.reciprocal_rank_at_5 === null ? [] : [entry.reciprocal_rank_at_5]);
  const refusals = results.flatMap(entry => entry.over_refusal === null ? [] : [entry.over_refusal]);
  const declined = refusals.filter(Boolean).length;
  const must_pass_failures = results.filter(entry => entry.must_pass && !entry.passed).map(entry => entry.id);
  const index = db.prepare(`SELECT source_id, title, version, status, count(p.ordinal) AS passages
    FROM sources LEFT JOIN passages p USING (source_id) GROUP BY source_id ORDER BY source_id`).all();
  const report = { split, profile, evaluation_hash: hash, node_version: process.version, prompt_version: promptVersions[profile],
    ...modelVersions, transport: server ? 'http_api' : 'pipeline',
    index, median_latency_ms, latency_ms: { p50: percentile(.5), p95: percentile(.95), p99: percentile(.99) },
    metrics, mrr_at_5: meanRank(ranks),
    over_refusal: { count: declined, total: refusals.length, percent: refusals.length ? round(100 * declined / refusals.length) : null,
      confidence_95_percent: confidence(declined, refusals.length) }, must_pass_failures, by_category, cases: results };
  if (values.compare) report.comparison = compare(report, parseJson(await readFile(values.compare, 'utf8')));
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ report: output, metrics, mrr_at_5: report.mrr_at_5, over_refusal: report.over_refusal,
    latency_ms: report.latency_ms, must_pass_failures, comparison: report.comparison }, null, 2));
  const regression = report.comparison && (Object.values(report.comparison.regressions).some(ids => ids.length) ||
    Object.values(report.comparison.metric_delta_points).some(delta => delta < 0));
  if ((values['check-targets'] && (must_pass_failures.length || Object.values(metrics).some(metric => metric.met === false))) ||
      (values['check-regressions'] && regression)) process.exitCode = 1;
} finally {
  db.close();
  server?.close();
}
