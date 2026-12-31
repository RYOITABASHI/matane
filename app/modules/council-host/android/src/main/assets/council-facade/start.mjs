// Asset tree repaired 2026-11-30: facade/http/pairing.js restored to the bundle;
// this comment also advances the asset version stamp so hosts redeploy the tree.
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConfiguredHttpServer } from './facade/http/server.js';

// The APK deploys this directory from Android assets. Keep bundled and user-created
// personas beside the deployed backend rather than relying on the build machine's cwd.
process.env.COUNCIL_PERSONAS_DIR ??= resolve(dirname(fileURLToPath(import.meta.url)), 'personas');

// The bundled Nuwa skill also lives beside this launcher. The Android host runs
// the facade with the CLI home as cwd, so the backend's cwd-relative default
// cannot find it; pin it to the deployed tree instead.
process.env.NUWA_SKILL_PATH ??= resolve(dirname(fileURLToPath(import.meta.url)), 'nuwa-skill');

// The standalone CLI checks for seat executables before listening.
// The Android host only needs the HTTP factory until seats are delegated.
const supervisorPid = Number(process.env.COUNCIL_SUPERVISOR_PID);
if (supervisorPid) {
  const checkParent = () => {
    if (process.ppid !== supervisorPid) process.exit(0);
  };
  checkParent();
  setInterval(checkParent, 1000).unref();
}

const server = createConfiguredHttpServer();
server.listen(Number(process.env.COUNCIL_HTTP_PORT), process.env.COUNCIL_HTTP_HOST, () => {
  const readyFile = process.env.COUNCIL_READY_FILE;
  if (readyFile) writeFileSync(readyFile, String(process.pid));
});
