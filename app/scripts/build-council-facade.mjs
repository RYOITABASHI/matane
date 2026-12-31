#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const appDirectory = resolve(scriptDirectory, '..');
const repositoryDirectory = resolve(appDirectory, '..');
const backendDirectory = join(repositoryDirectory, 'backend');
const backendDist = join(backendDirectory, 'dist');
const facadeAssets = join(appDirectory, 'modules/council-host/android/src/main/assets/council-facade');

function option(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function run(command, args, cwd) {
  execFileSync(command, args, { cwd, stdio: 'inherit' });
}

function npmInvocation(args) {
  if (process.platform !== 'win32') return { command: 'npm', args };
  // The restricted Windows runner cannot spawn .cmd shims directly. Invoke npm's
  // CLI through the same Node installation instead.
  return {
    command: process.execPath,
    args: [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...args],
  };
}

function ensureBackendBuild() {
  if (!existsSync(join(backendDirectory, 'node_modules/typescript/bin/tsc'))) {
    const invocation = npmInvocation(['ci', '--ignore-scripts', '--no-audit', '--no-fund']);
    run(invocation.command, invocation.args, backendDirectory);
  }
  const invocation = npmInvocation(['run', 'build']);
  run(invocation.command, invocation.args, backendDirectory);
}

function copyTree(source, destination) {
  mkdirSync(destination, { recursive: true });
  cpSync(source, destination, { recursive: true, force: true });
}

function assetFiles(root) {
  const files = [];
  const visit = current => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) visit(path);
      else files.push(path);
    }
  };
  visit(root);
  return files;
}

function refreshVersion() {
  const hash = createHash('sha256');
  const versionPath = join(facadeAssets, 'version.txt');
  for (const path of assetFiles(facadeAssets)) {
    if (path === versionPath) continue;
    hash.update(path.slice(facadeAssets.length + 1).replaceAll('\\', '/'));
    hash.update('\0');
    hash.update(readFileSync(path).toString('utf8').replace(/\r\n?/g, '\n'));
    hash.update('\0');
  }
  writeFileSync(versionPath, `${hash.digest('hex')}\n`);
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : undefined;
      probe.close(error => error ? reject(error) : resolvePort(port));
    });
  });
}

function request(port, token, method, path, body) {
  return new Promise((resolveRequest, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const client = httpRequest({
      hostname: '127.0.0.1',
      port,
      path,
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(payload === undefined ? {} : {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        }),
      },
    }, response => {
      let output = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { output += chunk; });
      response.on('end', () => {
        try {
          resolveRequest({ status: response.statusCode, body: JSON.parse(output) });
        } catch (error) {
          reject(error);
        }
      });
    });
    client.on('error', reject);
    client.end(payload);
  });
}

async function checkStartupBundle() {
  const port = await freePort();
  const token = randomBytes(18).toString('base64url');
  const home = join(facadeAssets, `.build-check-${process.pid}`);
  mkdirSync(home, { recursive: true });
  const child = spawn(process.execPath, [join(facadeAssets, 'start.mjs')], {
    cwd: facadeAssets,
    env: {
      ...process.env,
      COUNCIL_HOME: home,
      COUNCIL_HTTP_HOST: '127.0.0.1',
      COUNCIL_HTTP_PORT: String(port),
      COUNCIL_HTTP_TOKEN: token,
      COUNCIL_PRINCIPAL: 'host:operator',
      COUNCIL_HUMAN_PRINCIPALS: 'host:operator',
      COUNCIL_EXECUTOR_KINDS: '',
      OSHI_LOCAL_PERSONAS_PATH: join(home, 'local-personas.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const stop = () => {
    if (child.exitCode === null) child.kill('SIGTERM');
  };
  try {
    let health;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (child.exitCode !== null) throw new Error(`startup bundle exited early: ${output}`);
      try {
        health = await request(port, token, 'GET', '/health');
        if (health.status === 200) break;
      } catch {
        // The Node child may still be loading the bundled module tree.
      }
      await new Promise(resolveDelay => setTimeout(resolveDelay, 100));
    }
    if (health?.status !== 200) throw new Error(`startup bundle did not become healthy: ${output}`);

    const personas = await request(port, token, 'GET', '/personas');
    if (personas.status !== 200 || !Array.isArray(personas.body?.personas)) {
      throw new Error(`GET /personas was not exposed by the APK bundle: ${JSON.stringify(personas)}`);
    }
    const local = await request(port, token, 'POST', '/personas/local', {
      id: 'local-build-check', name: 'Build check', personality: 'build-time route check', material: '',
    });
    if (local.status !== 200 || local.body?.persona?.id !== 'local-build-check') {
      throw new Error(`POST /personas/local was not exposed by the APK bundle: ${JSON.stringify(local)}`);
    }
  } finally {
    stop();
    await new Promise(resolveExit => {
      if (child.exitCode !== null) resolveExit();
      else child.once('exit', resolveExit);
    });
    rmSync(home, { recursive: true, force: true });
  }
}

const sourceDist = option('--source-dist');
const sourcePersonas = option('--personas-dir') ?? join(backendDirectory, 'personas');
const sourceNuwa = option('--nuwa-dir') ?? join(backendDirectory, 'nuwa-skill');
if (!sourceDist) ensureBackendBuild();
const dist = sourceDist ? resolve(sourceDist) : backendDist;
if (!existsSync(join(dist, 'http/server.js'))) throw new Error(`Backend build is missing: ${join(dist, 'http/server.js')}`);
if (!existsSync(join(sourcePersonas, 'manifest.json'))) throw new Error(`Persona bundle is missing: ${join(sourcePersonas, 'manifest.json')}`);
if (!existsSync(join(sourceNuwa, 'SKILL.md'))) throw new Error(`Nuwa skill bundle is missing: ${join(sourceNuwa, 'SKILL.md')}`);
// The public app is an empty vessel: it ships no persona, only the empty manifest. Every persona is
// distilled on the device from materials the user supplies.
{
  const bundled = readdirSync(sourcePersonas);
  const { personas } = JSON.parse(readFileSync(join(sourcePersonas, 'manifest.json'), 'utf8'));
  if (bundled.length !== 1 || !Array.isArray(personas) || personas.length !== 0) {
    throw new Error(`The APK must not bundle personas; ${sourcePersonas} must hold only an empty manifest.json (found: ${bundled.join(', ')})`);
  }
}

for (const directory of ['core', 'drivers', 'executor', 'http', 'mcp', 'packet', 'store']) {
  rmSync(join(facadeAssets, 'facade', directory), { recursive: true, force: true });
}
rmSync(join(facadeAssets, 'personas'), { recursive: true, force: true });
rmSync(join(facadeAssets, 'nuwa-skill'), { recursive: true, force: true });
copyTree(dist, join(facadeAssets, 'facade'));
copyTree(sourcePersonas, join(facadeAssets, 'personas'));
copyTree(sourceNuwa, join(facadeAssets, 'nuwa-skill'));
// Claude Code is not part of the public app; drop launchers left by older builds.
for (const stale of ['claude-login-url.mjs', 'claude-login.mjs', 'claude-proxy.mjs']) {
  rmSync(join(facadeAssets, stale), { recursive: true, force: true });
}
copyFileSync(join(scriptDirectory, 'login-process.mjs'), join(facadeAssets, 'login-process.mjs'));
refreshVersion();
await checkStartupBundle();
