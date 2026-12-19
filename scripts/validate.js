import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ingest } from '../src/repository.js';
import { manifest } from '../src/config.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const workspace = await mkdtemp(join(tmpdir(), 'knowledge-validation-'));
const pilot = join(workspace, 'pilot.sqlite3');
const final = join(workspace, 'final.sqlite3');
const finalManifest = join(root, 'fixtures', 'final', 'manifest.json');

function run(...args) {
  const { status, error } = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
  if (error) throw error;
  if (status !== 0) process.exitCode = 1;
}

try {
  await ingest(pilot, manifest);
  await ingest(final, finalManifest);
  run('--test', 'tests/app.test.js');
  const reports = 'data/reports';
  const throughApi = ['scripts/evaluate.js', '--through-api'];
  const baseline = `${reports}/capstone-baseline.json`;
  run(...throughApi, '--db', pilot, '--profile', 'baseline', '--output', baseline);
  run(...throughApi, '--db', pilot, '--profile', 'prompt', '--compare', baseline, '--output', `${reports}/capstone-prompt.json`);
  run(...throughApi, '--db', pilot, '--compare', 'fixtures/evaluation/reference.json', '--check-targets', '--check-regressions',
    '--output', `${reports}/capstone-development.json`);
  run(...throughApi, '--db', pilot, '--split', 'held-out', '--check-targets', '--output', `${reports}/capstone-legacy-regression.json`);
  run(...throughApi, '--db', final, '--split', 'final', '--check-targets', '--output', `${reports}/capstone-final.json`);
} finally {
  await rm(workspace, { recursive: true, force: true });
}
