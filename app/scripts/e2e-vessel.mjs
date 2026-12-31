// End-to-end check of the empty vessel on a real device, driven through the app's own API client
// (src/api.ts, src/friendApi.ts) in the same order as the create screen:
//   (a) user materials -> POST /nuwa/drafts/:id   (b) Nuwa distillation run -> output
//   (c) POST /personas/local -> friend meeting -> mention -> persona reply
// Run through scripts/e2e-vessel.sh, which forwards the on-device facade port and supplies
// E2E_BASE_URL / E2E_TOKEN. The token is never printed.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  createNuwaDraft, fetchMeeting, fetchNuwaDraft, fetchNuwaOutput, fetchRunner, postMention, resumeNuwaDraft,
  runNuwaDraft, FacadeError,
} from '../src/api.ts';
import { createFriendMeeting, fetchPersonas, FRIEND_SEAT_ID, OPENING_NOTE_TEXT, upsertLocalPersona } from '../src/friendApi.ts';
import { extractMaterialText, materialProvenance } from '../src/nuwaMaterials.ts';

const base = process.env.E2E_BASE_URL;
const token = process.env.E2E_TOKEN;
// The public app ships Codex as its only agent.
const kind = process.env.E2E_KIND ?? 'codex';
const materialsDir = process.env.E2E_MATERIALS;
const evidence = process.env.E2E_EVIDENCE;
const name = process.env.E2E_NAME ?? '坂本龍馬';
const tier = process.env.E2E_TIER ?? '快速';
const userLine = process.env.E2E_USER_LINE ?? '仲間と意見が割れたとき、あなたならどうまとめますか。';
// E2E_WEB=historical|living distils from web research; E2E_MATERIALS may then be '-' (none).
const web = process.env.E2E_WEB;
if (web !== undefined && web !== 'historical' && web !== 'living') throw new Error('E2E_WEB must be historical or living');
if (!base || !token || !materialsDir || !evidence || kind !== 'codex') {
  throw new Error('E2E_BASE_URL, E2E_TOKEN, E2E_KIND (codex), E2E_MATERIALS and E2E_EVIDENCE are required');
}
mkdirSync(evidence, { recursive: true });
const log = (...args) => console.log(new Date().toISOString(), ...args);
const save = (file, value) => writeFileSync(join(evidence, file), typeof value === 'string' ? value : JSON.stringify(value, null, 2));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// E2E_RESUME_ID continues an existing draft (for example one stopped at the Phase 2 checkpoint).
const resumeId = process.env.E2E_RESUME_ID;
const id = resumeId ?? `local-e2e${Date.now().toString(36)}`;

// The vessel ships no persona: before anything is created the registry holds no bundled entry.
const before = await fetchPersonas(base, token);
save('00-personas-before.json', before);
log('personas before:', before.length, before.filter(persona => !persona.id.startsWith('local-')).map(persona => persona.id));

// (a) A draft without material is refused by the facade.
for (const [label, materials] of [['none', []], ['blank', [{ id: 'm0', name: 'blank.txt', text: ' \n', type: 'text/plain', origin: 'pasted_text', created_at: new Date().toISOString() }]]]) {
  try {
    await createNuwaDraft(base, token, `${id}-${label}`, { name, focus: '', tier, materials });
    throw new Error(`material-free draft (${label}) was accepted`);
  } catch (error) {
    if (!(error instanceof FacadeError) || error.status !== 400) throw error;
    log(`material-free draft (${label}) refused:`, error.status, error.code ?? '');
  }
}

// (a) The user's own materials, read exactly as the picker hands them to the create screen.
const materials = materialsDir === '-' ? [] : readdirSync(materialsDir).filter(file => file.endsWith('.txt')).sort().map((file, index) => ({
  id: `material-e2e-${index}`,
  name: basename(file),
  text: extractMaterialText(file, readFileSync(join(materialsDir, file), 'utf8')),
  type: 'text/plain',
  origin: 'file',
  created_at: new Date().toISOString(),
}));
save('01-materials-provenance.json', materialProvenance(materials));
log('materials:', materials.map(material => `${material.name}(${material.text.length})`).join(', '));

// (b) Single run on the Codex seat.
let state;
if (resumeId) {
  state = await fetchNuwaDraft(base, token, id);
  save('02-resumed-from.json', state);
  log('resuming draft:', id, state.phase, state.status);
  // A draft still running on the device is only watched again, not restarted.
  if (state.status !== 'running') state = await resumeNuwaDraft(base, token, id, kind);
} else {
  state = await createNuwaDraft(base, token, id, { name, focus: '', tier, materials, ...(web ? { web_research: true, subject: web } : {}) });
  log('draft created:', state.id, state.phase, state.status, 'mode' in state ? state.mode : 'single');
  state = await runNuwaDraft(base, token, id, kind);
}
const deadline = Date.now() + Number(process.env.E2E_TIMEOUT_MS ?? 3 * 60 * 60 * 1000);
let lastPhase = '';
while (state.status !== 'completed') {
  if (Date.now() > deadline) throw new Error(`distillation timed out in ${state.phase}/${state.status}`);
  if (state.status === 'checkpoint') {
    // The skill's single Phase 2 confirmation; the create screen offers "続ける" here.
    save('02-phase2-checkpoint.json', state);
    log('Phase 2 checkpoint reached; resuming as the create screen does');
    state = await resumeNuwaDraft(base, token, id, kind);
    continue;
  }
  if (state.status === 'failed' || state.status === 'stopped' || state.status === 'cancelled') {
    save('02-distill-failed.json', state);
    throw new Error(`distillation ended ${state.status}: ${state.stopped_reason ?? state.final_message ?? ''}`);
  }
  if (`${state.phase}/${state.status}` !== lastPhase) {
    lastPhase = `${state.phase}/${state.status}`;
    log('distilling:', lastPhase);
  }
  await sleep(15_000);
  try {
    state = await fetchNuwaDraft(base, token, id);
  } catch (error) {
    // A slow facade answer during a long phase is not a distillation failure; poll again.
    if (!(error instanceof FacadeError) || error.kind !== 'unreachable') throw error;
    log('poll unreachable; retrying');
  }
}
save('03-draft-final-state.json', state);
const output = await fetchNuwaOutput(base, token, id);
save('04-nuwa-output.json', output);
log('distillation completed:', state.phase, 'personality chars:', String(output.personality ?? '').length);
if (output.copyright_blocked) throw new Error('output is copyright-blocked');

// (c) Register the persona on the device and talk to it, as the create screen's trial chat does.
const personality = String(output.personality ?? output.core ?? '');
const casebook = String(output.casebook ?? '');
const voice = String(output.voice ?? '');
await upsertLocalPersona(base, token, {
  id, name: String(output.name ?? name), personality,
  material: String(output.material ?? [casebook, voice].filter(Boolean).join('\n\n')),
  provenance: { type: web ? 'web-research' : 'user-materials', count: materials.length, created_at: new Date().toISOString() },
  blind_spots: String(output.blind_spots ?? ''), casebook, voice,
});
const after = await fetchPersonas(base, token);
save('05-personas-after.json', after);
log('personas after:', after.map(persona => `${persona.id}:${persona.name}`));
const seat = 'codex-cli';
const meeting = await createFriendMeeting(base, token, {
  id, name: String(output.name ?? name), description: '', tags: [], blind_spots: String(output.blind_spots ?? ''), validation: String(output.validation ?? ''),
}, seat);
log('friend meeting:', meeting.meeting_id, seat);

async function exchange(text, label) {
  await postMention(base, token, meeting.meeting_id, { seat_id: FRIEND_SEAT_ID, text });
  const until = Date.now() + 10 * 60 * 1000;
  for (;;) {
    await sleep(3_000);
    const runner = await fetchRunner(base, token, meeting.meeting_id);
    if (runner.phase === 'running' && Date.now() < until) continue;
    const data = await fetchMeeting(base, token, meeting.meeting_id);
    const answers = data.packets.new_packets.filter(entry => entry.packet_state.version === 'current' && entry.packet.header.kind === 'answer');
    const reply = answers.at(-1)?.packet.body.body;
    save(`06-chat-${label}.json`, { runner, sent: text, reply, packets: data.packets.new_packets.length });
    if (!reply) throw new Error(`no persona reply (${label}); runner phase ${runner.phase}`);
    log(`reply (${label}):`, String(reply).slice(0, 400));
    return reply;
  }
}
await exchange(OPENING_NOTE_TEXT, 'opening');
await exchange(userLine, 'user');
save('07-summary.json', { id, kind, name, tier, meeting_id: meeting.meeting_id, result: 'passed' });
log('E2E passed');
