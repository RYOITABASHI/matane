// Checks that friend chats created before Claude was removed still answer, now through Codex.
// Like the friend screen, it first re-registers each persona from the app's copy (here the
// distillation output saved as evidence), since the facade's registry does not survive an update.
// Run as: E2E_SCRIPT=scripts/e2e-legacy-chat.mjs E2E_LEGACY='<meeting>|<persona id>|<04-nuwa-output.json>;...' \
//   scripts/e2e-vessel.sh codex - <evidence-dir>
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fetchMeeting, fetchRunner, postMention } from '../src/api.ts';
import { fetchPersonas, FRIEND_SEAT_ID, upsertLocalPersona } from '../src/friendApi.ts';

const base = process.env.E2E_BASE_URL;
const token = process.env.E2E_TOKEN;
const evidence = process.env.E2E_EVIDENCE;
const legacy = (process.env.E2E_LEGACY ?? '').split(';').filter(Boolean).map(entry => entry.split('|'));
const line = process.env.E2E_USER_LINE ?? 'お久しぶりです。最近どうしてました？';
if (!base || !token || !evidence || legacy.length === 0) throw new Error('E2E_BASE_URL, E2E_TOKEN, E2E_EVIDENCE and E2E_LEGACY are required');
mkdirSync(evidence, { recursive: true });
const log = (...args) => console.log(new Date().toISOString(), ...args);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

log('personas before re-registration:', (await fetchPersonas(base, token)).map(persona => `${persona.id}:${persona.name}`));
for (const [, personaId, outputPath] of legacy) {
  const output = JSON.parse(readFileSync(outputPath, 'utf8'));
  await upsertLocalPersona(base, token, {
    id: personaId, name: String(output.name), personality: String(output.personality ?? output.core ?? ''),
    material: String(output.material ?? ''), provenance: { type: 'web-research', count: 0, created_at: new Date().toISOString() },
    blind_spots: String(output.blind_spots ?? ''), casebook: String(output.casebook ?? ''), voice: String(output.voice ?? ''),
  });
}
log('personas after re-registration:', (await fetchPersonas(base, token)).map(persona => `${persona.id}:${persona.name}`));
for (const [id] of legacy) {
  const before = await fetchMeeting(base, token, id);
  const count = before.packets.new_packets.length;
  await postMention(base, token, id, { seat_id: FRIEND_SEAT_ID, text: line });
  const until = Date.now() + 10 * 60 * 1000;
  let reply;
  for (;;) {
    await sleep(3_000);
    const runner = await fetchRunner(base, token, id);
    if (runner.phase === 'running' && Date.now() < until) continue;
    const data = await fetchMeeting(base, token, id);
    const answers = data.packets.new_packets.slice(count)
      .filter(entry => entry.packet_state.version === 'current' && entry.packet.header.kind === 'answer');
    reply = answers.at(-1)?.packet.body.body;
    writeFileSync(join(evidence, `chat-${id}.json`), JSON.stringify({ runner, sent: line, reply }, null, 2));
    if (!reply) throw new Error(`no reply in ${id}; runner phase ${runner.phase}`);
    break;
  }
  log(`reply ${id}:`, String(reply).slice(0, 400));
}
log('legacy chats passed');
