import { spawn } from 'node:child_process';
import { startCodexProxy } from './facade/drivers/claude.js';

try {
  const command = process.env.COUNCIL_CODEX_COMMAND;
  if (!command) throw new Error('Codex command is missing');
  const launcher = await startCodexProxy(process.env, 10 * 60 * 1000);
  try {
    const child = spawn(command, ['-c', 'cli_auth_credentials_store="file"', 'login', '--device-auth'], {
      env: launcher.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stop = () => child.kill('SIGKILL');
    process.stdin.resume();
    process.stdin.pipe(child.stdin);
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', chunk => process.stdout.write(launcher.redact(String(chunk))));
    }
    process.exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => resolve(code ?? 1));
    });
  } finally {
    launcher.stop();
  }
} catch {
  process.exitCode = 1;
}
