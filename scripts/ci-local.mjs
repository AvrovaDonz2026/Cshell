#!/usr/bin/env node
// Local CI entrypoint mirroring .github/workflows/ci.yml required jobs.
//
// Commands:
//   all                 static checks + image + backends + bot (default)
//   static              Bot real-Redis tests + Rust/Web/license/harness/proxy-smoke checks
//   image               container image build + release contents check
//   backends            real Sub2API integration + browser for selected modes
//   bot                 Bot end-to-end contract (real upstream, simulated Telegram)
//   status              list leftover cshell containers/resources
//   cleanup             force-remove leftover cshell containers/volumes/networks
//
// Options: --mode=baseline-source|latest-image (single selection for backends/bot),
//          --engine=docker|podman, --checks=a,b,c (run only named static phases).
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { commandConfigure, commandDown, commandUp, sanitize } from './sub2api-ci-upstream.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = name => args.find(value => value.startsWith(`${name}=`))?.slice(name.length + 1);
const modes = arg('--mode') ? [arg('--mode')] : ['baseline-source', 'latest-image'];
const command = args.find(value => !value.startsWith('--')) || 'all';
const onlyChecks = arg('--checks')?.split(',').filter(Boolean);
const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
const reportDir = path.join(root, 'artifacts', 'ci-local', runId);
const engine = arg('--engine') || process.env.CONTAINER_ENGINE || (['docker', 'podman'].find(candidate => spawnSync(candidate, ['info'], { stdio: 'ignore' }).status === 0));
if (!['docker', 'podman'].includes(engine) || spawnSync(engine, ['info'], { stdio: 'ignore' }).status !== 0) throw new Error(`container runtime is unavailable: ${engine || '(none found)'}`);

function cshellResourceNames() {
  const listed = spawnSync(engine, ['ps', '-a', '--format', '{{.Names}}\t{{.Status}}'], { encoding: 'utf8' });
  return listed.stdout.split('\n').map(line => line.trim()).filter(Boolean).filter(line => /^cshell-(local|sub2api|bote2e)/.test(line));
}

async function status() {
  const version = spawnSync(engine, ['info', '--format', '{{.Version.Version}}'], { encoding: 'utf8', timeout: 30_000 });
  process.stdout.write(`${JSON.stringify({ engine, engineVersion: version.stdout.trim(), resources: cshellResourceNames() }, null, 2)}\n`);
}

async function cleanup() {
  const resources = cshellResourceNames();
  const removed = [];
  for (const line of resources) {
    const name = line.split('\t')[0];
    spawnSync(engine, ['rm', '--force', '--volumes', name], { stdio: 'ignore' });
    removed.push(name);
  }
  for (const volume of spawnSync(engine, ['volume', 'ls', '--format', '{{.Name}}'], { encoding: 'utf8' }).stdout.split('\n').map(v => v.trim()).filter(Boolean)) {
    if (!volume.startsWith('cshell-sub2api-') && !volume.startsWith('cshell-local-')) continue;
    spawnSync(engine, ['volume', 'rm', '--force', volume], { stdio: 'ignore' });
    removed.push(volume);
  }
  for (const network of spawnSync(engine, ['network', 'ls', '--format', '{{.Name}}'], { encoding: 'utf8' }).stdout.split('\n').map(v => v.trim()).filter(Boolean)) {
    if (!network.startsWith('cshell-sub2api-') && !network.startsWith('cshell-local-')) continue;
    spawnSync(engine, ['network', 'rm', '--force', network], { stdio: 'ignore' });
    removed.push(network);
  }
  const leftovers = cshellResourceNames();
  process.stdout.write(`${JSON.stringify({ removed, leftovers }, null, 2)}\n`);
  if (leftovers.length > 0) throw new Error(`cleanup left resources behind: ${leftovers.join(', ')}`);
}

if (command === 'status') { await status(); process.exit(0); }
if (command === 'cleanup') { await cleanup(); process.exit(0); }

await mkdir(reportDir, { recursive: true });
const result = { runId, engine, command, startedAt: new Date().toISOString(), backends: [], checks: [] };
const phases = [];
function run(name, commandName, commandArgs, options = {}) {
  if (onlyChecks && !onlyChecks.includes(name)) return null;
  const started = Date.now();
  const proc = spawnSync(commandName, commandArgs, { cwd: root, encoding: 'utf8', env: process.env, maxBuffer: 16 * 1024 * 1024, ...options });
  const output = `${proc.stdout || ''}${proc.stderr || ''}`;
  phases.push({ name, ok: proc.status === 0, exitCode: proc.status, durationMs: Date.now() - started, output: sanitize(output).slice(-12000) });
  if (proc.status !== 0) throw new Error(`${name} failed (exit ${proc.status})`);
  return proc;
}
let botTestRedisContainer = null;

function stopBotTestRedis() {
  if (!botTestRedisContainer) return;
  spawnSync(engine, ['rm', '--force', botTestRedisContainer], { stdio: 'ignore' });
  botTestRedisContainer = null;
}

process.once('exit', stopBotTestRedis);

async function startBotTestRedis() {
  const name = `cshell-bote2e-ci-redis-${randomBytes(4).toString('hex')}`;
  const password = randomBytes(24).toString('base64url');
  botTestRedisContainer = name;
  const started = spawnSync(engine, [
    'run', '--detach', '--name', name, '--publish', '127.0.0.1::6379',
    'docker.io/library/redis:7-alpine',
    'redis-server', '--save', '', '--appendonly', 'no', '--requirepass', password,
  ], { encoding: 'utf8' });
  if (started.status !== 0) throw new Error(`disposable Bot test Redis failed to start (exit ${started.status})`);

  const published = spawnSync(engine, ['port', name, '6379/tcp'], { encoding: 'utf8' });
  const address = (published.stdout || '').trim().split(/\r?\n/).at(-1);
  const match = address?.match(/^127\.0\.0\.1:(\d+)$/);
  if (published.status !== 0 || !match) throw new Error('disposable Bot test Redis did not publish a loopback port');

  let ready = false;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const probe = spawnSync(engine, ['exec', name, 'redis-cli', '--no-auth-warning', '-a', password, 'PING'], { encoding: 'utf8', timeout: 2_000 });
    if (probe.status === 0 && probe.stdout.trim() === 'PONG') { ready = true; break; }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (!ready) throw new Error('disposable Bot test Redis did not answer PING');
  return `redis://:${encodeURIComponent(password)}@127.0.0.1:${match[1]}/0`;
}

async function runBotRedisTests() {
  const phase = 'bot-real-redis-tests';
  if (onlyChecks && !onlyChecks.includes(phase)) return;
  const env = { ...process.env, CONTAINER_ENGINE: engine };
  try {
    if (!env.BOT_TEST_REDIS_URL) env.BOT_TEST_REDIS_URL = await startBotTestRedis();
    run(phase, 'npm', ['--prefix', 'bot', 'test'], { env });
  } finally {
    stopBotTestRedis();
  }
}

try {
  if (command === 'all' || command === 'static') {
    await runBotRedisTests();
    run('rust-license-gate', 'node', ['scripts/release-licenses.mjs', 'rust']);
    run('rust-fmt', 'cargo', ['fmt', '--all', '--', '--check']);
    run('rust-tests', 'cargo', ['test', '--locked']);
    run('build-cshell-for-smoke', 'cargo', ['build', '--locked']);
    run('proxy-smoke', 'node', ['scripts/proxy-smoke.mjs', '--binary', 'target/debug/cshell']);
    run('rust-clippy', 'cargo', ['clippy', '--all-targets', '--all-features', '--locked', '--', '-D', 'warnings']);
    run('web-dependencies', 'pnpm', ['install', '--frozen-lockfile'], { cwd: path.join(root, 'web') });
    run('web-lint', 'pnpm', ['--dir', 'web', 'lint:check']);
    run('web-typecheck', 'pnpm', ['--dir', 'web', 'typecheck']);
    run('web-tests', 'pnpm', ['--dir', 'web', 'test:run']);
    run('web-build', 'pnpm', ['--dir', 'web', 'build']);
    run('npm-license-gate', 'node', ['scripts/release-licenses.mjs', 'npm']);
    run('release-artifacts-package', 'node', [path.join(root, 'scripts/release-artifacts.mjs'), 'package'], { cwd: path.join(root, 'web') });
    run('release-artifacts-check', 'node', [path.join(root, 'scripts/release-artifacts.mjs'), 'check'], { cwd: path.join(root, 'web') });
    run('harness-upstream-tests', 'node', ['--test', 'scripts/sub2api-ci-upstream.test.mjs']);
    run('harness-local-loop-tests', 'node', ['--test', 'scripts/cshell-local-real.test.mjs']);
  }
  if (command === 'all' || command === 'image') {
    run('docker-image-build', engine, ['build', '-t', `cshell-ci:${runId}`, '.']);
    const imageTar = path.join(reportDir, 'cshell-image.tar');
    const imageCid = run('docker-image-create', engine, ['create', `cshell-ci:${runId}`]).stdout.trim();
    try { run('docker-image-export', engine, ['export', imageCid, '-o', imageTar]); run('docker-image-inspection', 'python3', ['scripts/release-image-check.py', imageTar]); } finally { run('docker-image-remove', engine, ['rm', imageCid]); run('docker-image-delete', engine, ['rmi', `cshell-ci:${runId}`]); }
  }
  if (command === 'all' || command === 'backends') {
    for (const mode of modes) {
      if (!['baseline-source', 'latest-image'].includes(mode)) throw new Error(`unsupported backend mode ${mode}`);
      const manifestPath = path.join(reportDir, `${mode}.manifest.json`);
      const env = {
        ...process.env, CONTAINER_ENGINE: engine, SUB2API_MODE: mode,
        SUB2API_MANIFEST: manifestPath,
        SUB2API_ADMIN_EMAIL: process.env.SUB2API_ADMIN_EMAIL || `ci-${randomBytes(4).toString('hex')}@example.invalid`,
        SUB2API_ADMIN_PASSWORD: process.env.SUB2API_ADMIN_PASSWORD || `Local-ci-${randomBytes(16).toString('hex')}-123`,
        SUB2API_TEST_EMAIL: process.env.SUB2API_TEST_EMAIL || `test-${randomBytes(4).toString('hex')}@example.invalid`,
        SUB2API_TEST_PASSWORD: process.env.SUB2API_TEST_PASSWORD || `Test-ci-${randomBytes(16).toString('hex')}-123`,
        CI_REGISTRATION_ENABLED: 'true', RUNNER_TEMP: reportDir,
      };
      // This lane is ephemeral: ignore fixed-name overrides intended for a
      // long-lived profile and let commandUp generate a unique resource suffix.
      delete env.SUB2API_NAMES_PREFIX;
      delete env.SUB2API_SUFFIX;
      const backend = { mode, manifestPath, startedAt: new Date().toISOString(), phases: [] };
      result.backends.push(backend);
      let manifest;
      try {
        const upEnv = { ...env, SUB2API_EMAIL_CATCHER: 'true' };
        const up = await commandUp({ mode, manifest: manifestPath }, upEnv);
        manifest = up;
        await writeFile(manifestPath, `${JSON.stringify(up, null, 2)}\n`);
        backend.version = up.imageReference;
        backend.resolved = up.resolved;
        await commandConfigure({ manifest: manifestPath }, env);
        const register = await fetch(`${up.upstreamUrl}/api/v1/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: env.SUB2API_TEST_EMAIL, password: env.SUB2API_TEST_PASSWORD }) });
        const registered = await register.json().catch(() => null);
        if (!register.ok || registered?.code !== 0) throw new Error(`regular test account registration failed: HTTP ${register.status}`);
        const cshellPort = 19000 + Math.floor(Math.random() * 1000);
        const cshellLog = path.join(reportDir, `${mode}-cshell.log`);
        const binary = path.join(root, 'target/debug/cshell');
        run(`${mode}-build-cshell-binary`, 'cargo', ['build', '--locked']);
        const cshellEnv = { ...env, SUB2API_UPSTREAM: up.upstreamUrl, CSHELL_LISTEN: `127.0.0.1:${cshellPort}`, CSHELL_STATIC_DIR: path.join(root, 'web/dist'), CSHELL_BOT_API_URL: 'http://127.0.0.1:1', CSHELL_BOT_ALLOW_PRIVATE_HTTP: 'true', CSHELL_BOT_INTERNAL_TOKEN: 'ci-bot-internal-token-at-least-32-characters' };
        const logFd = await import('node:fs/promises').then(fs => fs.open(cshellLog, 'a'));
        const child = spawn(binary, [], { cwd: root, env: cshellEnv, stdio: ['ignore', logFd.fd, logFd.fd], detached: true });
        child.unref();
        const pid = child.pid;
        await logFd.close();
        if (!Number.isInteger(pid)) throw new Error('could not start Cshell');
        try {
          const base = `http://127.0.0.1:${cshellPort}`;
          let healthy = false;
          for (let retry = 0; retry < 60; retry++) { try { healthy = (await fetch(`${base}/_cshell/health`)).ok; } catch {} if (healthy) break; await new Promise(resolve => setTimeout(resolve, 1000)); }
          if (!healthy) throw new Error('Cshell failed readiness check');
          const user = await (await fetch(`${up.upstreamUrl}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: env.SUB2API_TEST_EMAIL, password: env.SUB2API_TEST_PASSWORD }) })).json();
          const negative = await fetch(`${base}/bot/v1/bindings/code`, { method: 'POST', headers: { authorization: `Bearer ${user.data.access_token}`, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'mismatch@example.invalid', password: env.SUB2API_TEST_PASSWORD }) });
          if (negative.status !== 403) throw new Error('mismatched relay email was not rejected');
          const integrationEnv = { ...env, CSHELL_BASE_URL: base };
          delete integrationEnv.SUB2API_EMAIL_CATCHER;
          run(`${mode}-integration`, 'node', ['scripts/sub2api-integration.mjs'], { env: integrationEnv });
          const upstreamId = up.resolved?.digest || up.resolved?.commit || up.imageReference;
          run(`${mode}-browser`, 'node', ['scripts/sub2api-browser.mjs'], { env: { ...integrationEnv, SUB2API_EMAIL_CATCHER: 'true', SUB2API_MANIFEST: manifestPath, SUB2API_UPSTREAM_ID: upstreamId, SUB2API_BROWSER_ARTIFACTS: path.join(reportDir, `${mode}-browser`) } });
          backend.phases.push('real-upstream-integration', 'real-upstream-browser');
        } finally { try { process.kill(pid, 'SIGTERM'); } catch {} }
      } finally {
        if (manifest) await commandDown({ manifest: manifestPath }, env).catch(error => { backend.cleanupError = sanitize(error.message); });
        backend.finishedAt = new Date().toISOString();
      }
    }
  }
  if (command === 'all' || command === 'bot') {
    run('bot-local-e2e', process.execPath, ['scripts/bot-local-e2e.mjs'], { env: { ...process.env, CONTAINER_ENGINE: engine, BOT_E2E_SUB2API_MODE: arg('--mode') || 'latest-image' } });
  }
} catch (error) {
  result.error = sanitize(error.message);
  process.exitCode = 1;
} finally {
  stopBotTestRedis();
  result.phases = phases;
  result.finishedAt = new Date().toISOString();
  await writeFile(path.join(reportDir, 'report.json'), `${JSON.stringify(sanitize(result), null, 2)}\n`);
  console.log(`CI local report: ${path.join(reportDir, 'report.json')}`);
}
