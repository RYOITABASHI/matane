import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { request } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { createConfiguredHttpServer } from '../src/http/server.js';
import type { Packet } from '../src/packet/index.js';
import { connectOverStreams } from './http-stream.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const token = ['test', 'token'].join('-');
const authorization = `Bearer ${token}`;
let home: string;
let server: Server;

const runCli = vi.fn<(config: { kind: string }, prompt: string) => Promise<string>>(
  async (_config, prompt) => {
    const match = /あなたは「(.+?)」です/u.exec(prompt);
    return match ? `${match[1]}からの返事` : 'いつもの返事';
  },
);

function call<Body = unknown>(path: string, method = 'GET', input?: unknown) {
  const payload = input === undefined ? undefined : JSON.stringify(input);
  return new Promise<{ status: number | undefined; body: Body }>((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', path, method,
      createConnection: () => connectOverStreams(server),
      headers: {
        Connection: 'close', Authorization: authorization,
        ...(payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
      },
    }, async response => {
      try {
        let body = '';
        response.setEncoding('utf8');
        for await (const chunk of response) body += chunk;
        resolve({ status: response.statusCode, body: JSON.parse(body) });
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
    req.end(payload);
  });
}

const waitForIdle = (id: string) => vi.waitFor(async () => {
  const runner = await call(`/meetings/${id}/runner`);
  expect(runner.body).toMatchObject({ phase: 'idle' });
}, { timeout: 7000 });

const packetsOf = async (id: string) =>
  (await call<{ new_packets: { packet: Packet }[] }>(`/meetings/${id}/packets`)).body.new_packets.map(({ packet }) => packet);

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'oshi-g1-'));
  const personasDir = join(home, 'personas');
  await mkdir(personasDir, { recursive: true });
  // Product shape: zero bundled personas.
  await writeFile(join(personasDir, 'manifest.json'), JSON.stringify({ personas: [] }));
  server = createConfiguredHttpServer({
    COUNCIL_PRINCIPAL: 'host:operator',
    COUNCIL_HUMAN_PRINCIPALS: 'host:operator',
    COUNCIL_HTTP_TOKEN: token,
    COUNCIL_HOME: home,
    COUNCIL_PERSONAS_DIR: personasDir,
    OSHI_LOCAL_PERSONAS_PATH: join(home, 'local-personas.json'),
  }, { runCli });
});

afterAll(async () => {
  if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  if (home) await rm(home, { recursive: true, force: true });
});

const haru = {
  id: 'local-haru', name: 'ハル', personality: '口調は穏やかで丁寧に。', material: '設定メモ：春の町に住む本屋の店主。',
};
const gen = {
  id: 'local-gen', name: 'ゲン', personality: '口調は率直で短く。', material: '',
};

test('local persona lifecycle: upsert, catalog privacy, delete', async () => {
  expect((await call('/personas')).body).toEqual({ personas: [] });

  const created = await call<{ persona: Record<string, unknown> }>('/personas/local', 'POST', haru);
  expect(created.status).toBe(200);
  expect(Object.keys(created.body.persona).sort()).toEqual(
    ['blind_spots', 'description', 'id', 'name', 'tags', 'validation']);
  expect(created.body.persona).toMatchObject({ id: 'local-haru', name: 'ハル', validation: 'user-created' });

  // Ids without the local- prefix and unknown fields are rejected.
  expect((await call('/personas/local', 'POST', { ...haru, id: 'aoi' })).status).toBe(400);
  expect((await call('/personas/local', 'POST', { ...haru, extra: 1 })).status).toBe(400);

  const catalog = await call<{ personas: { id: string }[] }>('/personas');
  expect(catalog.body.personas.map(persona => persona.id)).toEqual(['local-haru']);
  // The persona body (personality/material) is never in the catalog payload.
  expect(JSON.stringify(catalog.body)).not.toContain('設定メモ');

  expect((await call('/personas/local/local-haru', 'DELETE')).status).toBe(200);
  expect((await call('/personas')).body).toEqual({ personas: [] });
  expect((await call('/personas/local/local-haru', 'DELETE')).status).toBe(404);
});

test('local persona runs in a friend meeting with the creative preamble', async () => {
  await call('/personas/local', 'POST', haru);
  const created = await call<{ meeting_id: string }>('/meetings', 'POST', {
    mode: 'friend', topic: 'ハルとの会話',
    seats: [{ seat_id: 'friend', kind: 'claude-code-cli', persona_id: 'local-haru' }],
  });
  expect(created.status).toBe(201);
  const id = created.body.meeting_id;
  runCli.mockClear();
  expect((await call(`/meetings/${id}/mention`, 'POST', { seat_id: 'friend', text: 'こんにちは' })).status).toBe(202);
  await waitForIdle(id);
  expect(runCli).toHaveBeenCalledTimes(1);
  const prompt = runCli.mock.calls[0][1];
  expect(prompt).toMatch(/^あなたは、ユーザーが創作した架空のキャラクター/u);
  expect(prompt).not.toMatch(/^あなたは実在人物本人ではなく/u);
  expect(prompt).toContain('既存著作物の創作的表現を長文で再生産しない');
  expect(prompt).toContain('口調は穏やかで丁寧に');
  expect(prompt).toContain('設定メモ：春の町に住む本屋の店主');
  const packets = await packetsOf(id);
  expect(packets.map(packet => packet.header.kind)).toEqual(['agenda', 'note', 'answer']);
  expect(packets.at(-1)?.body).toEqual({ body: 'ハル（AI生成）\n\nいつもの返事' });
  expect((await call(`/meetings/${id}`, 'DELETE')).status).toBe(200);
});

test('friend replies overlapping the persona document are replaced before packet storage', async () => {
  const material = '架空の観測船が雲の向こうを進む。'.repeat(6);
  expect((await call('/personas/local', 'POST', { ...haru, material })).status).toBe(200);
  const created = await call<{ meeting_id: string }>('/meetings', 'POST', {
    mode: 'friend', topic: 'ハルとの会話',
    seats: [{ seat_id: 'friend', kind: 'claude-code-cli', persona_id: haru.id }],
  });
  const id = created.body.meeting_id;
  runCli.mockResolvedValueOnce(material);
  expect((await call(`/meetings/${id}/mention`, 'POST', { seat_id: 'friend', text: 'こんにちは' })).status).toBe(202);
  await waitForIdle(id);
  expect((await packetsOf(id)).at(-1)?.body).toEqual({
    body: 'ハル（AI生成）\n\n人格の資料と長く一致する部分があったため、返答を表示できませんでした。',
  });
  expect((await call(`/meetings/${id}`, 'DELETE')).status).toBe(200);
});

test('group meetings validate seats and reject malformed shapes', async () => {
  const create = (input: unknown) => call('/meetings', 'POST', input);
  // One seat is not a group.
  expect((await create({
    mode: 'group', topic: 'G', seats: [{ seat_id: 'g1', kind: 'codex-cli', persona_id: 'local-haru' }],
  })).status).toBe(400);
  // Every seat needs a persona.
  expect((await create({
    mode: 'group', topic: 'G',
    seats: [{ seat_id: 'g1', kind: 'codex-cli', persona_id: 'local-haru' }, { seat_id: 'g2', kind: 'codex-cli' }],
  })).status).toBe(400);
  // Unknown personas are rejected.
  expect((await create({
    mode: 'group', topic: 'G',
    seats: [
      { seat_id: 'g1', kind: 'codex-cli', persona_id: 'local-haru' },
      { seat_id: 'g2', kind: 'codex-cli', persona_id: 'local-nope' },
    ],
  })).status).toBe(400);
});

test('group chat: broadcast runs seats in order and each sees the previous replies', async () => {
  await call('/personas/local', 'POST', gen);
  const created = await call<{ meeting_id: string }>('/meetings', 'POST', {
    mode: 'group', topic: '二人の会話',
    seats: [
      { seat_id: 'g1', kind: 'codex-cli', persona_id: 'local-haru' },
      { seat_id: 'g2', kind: 'claude-code-cli', persona_id: 'local-gen' },
    ],
  });
  expect(created.status).toBe(201);
  const id = created.body.meeting_id;

  runCli.mockClear();
  expect((await call(`/meetings/${id}/mention`, 'POST', { seat_id: 'group', text: '二人とも、おはよう' })).status).toBe(202);
  await waitForIdle(id);
  expect(runCli).toHaveBeenCalledTimes(2);
  const firstPrompt = runCli.mock.calls[0][1];
  const secondPrompt = runCli.mock.calls[1][1];
  expect(firstPrompt).toContain('あなたは「ハル」です');
  expect(secondPrompt).toContain('あなたは「ゲン」です');
  // The second persona's context includes the first persona's reply, attributed by name,
  // without the stored "（AI生成）" header.
  expect(secondPrompt).toContain('ハルからの返事');
  expect(secondPrompt).not.toContain('ハル（AI生成）');

  let packets = await packetsOf(id);
  expect(packets.map(packet => packet.header.kind)).toEqual(['agenda', 'note', 'answer', 'answer']);
  expect(packets[2]?.body).toEqual({ body: 'ハル（AI生成）\n\nハルからの返事' });
  expect(packets[3]?.body).toEqual({ body: 'ゲン（AI生成）\n\nゲンからの返事' });

  // A directed mention reaches only the addressed persona.
  runCli.mockClear();
  expect((await call(`/meetings/${id}/mention`, 'POST', { seat_id: 'g2', text: 'ゲン、どう思う？' })).status).toBe(202);
  await waitForIdle(id);
  expect(runCli).toHaveBeenCalledTimes(1);
  expect(runCli.mock.calls[0][1]).toContain('あなたは「ゲン」です');
  packets = await packetsOf(id);
  expect(packets.map(packet => packet.header.kind)).toEqual(
    ['agenda', 'note', 'answer', 'answer', 'note', 'answer']);

  // The group meeting is listed under each member persona.
  const listing = await call<{ meeting_id: string }[]>('/meetings?persona_id=local-gen');
  expect(listing.body.map(meeting => meeting.meeting_id)).toContain(id);

  // Stop is accepted for group meetings (nothing running -> stopped: false).
  expect(await call(`/meetings/${id}/stop`, 'POST')).toEqual({ status: 202, body: { stopped: false } });
  expect((await call(`/meetings/${id}`, 'DELETE')).status).toBe(200);
});
