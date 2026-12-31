import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { createConfiguredHttpServer } from '../src/http/server.js';
import type { Packet } from '../src/packet/index.js';
import { connectOverStreams } from './http-stream.js';

/**
 * G1 group-chat naturalness evaluation (NOT part of the regular suite).
 *
 * Runs only with OSHI_EVAL=1. Drives the real facade with the real Codex and
 * Claude CLIs (the operator's own subscriptions on this machine), two fictional
 * original personas, and a scripted 10-turn user conversation. The transcript
 * is written to goals/oshi-persona-app/hidden_files/g1-group-eval/ for review.
 */
const ENABLED = process.env.OSHI_EVAL === '1';
vi.setConfig({ testTimeout: 3_600_000, hookTimeout: 120_000 });

const token = ['eval', 'token'].join('-');
const authorization = `Bearer ${token}`;
const outDir = fileURLToPath(new URL('../../../hidden_files/g1-group-eval/', import.meta.url));

let home: string;
let server: Server;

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

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function waitForIdle(id: string, timeoutMs = 900_000): Promise<string> {
  const started = Date.now();
  for (;;) {
    const runner = await call<{ phase: string }>(`/meetings/${id}/runner`);
    if (runner.body.phase === 'idle') return 'idle';
    if (runner.body.phase === 'error') return 'error';
    if (Date.now() - started > timeoutMs) return 'timeout';
    await sleep(5_000);
  }
}

const packetsOf = async (id: string) =>
  (await call<{ new_packets: { packet: Packet }[] }>(`/meetings/${id}/packets`)).body.new_packets.map(({ packet }) => packet);

const haru = {
  id: 'local-haru',
  name: 'ハル',
  personality: [
    '役柄：小さな書店「春風堂」の店主、34歳。',
    '口調：穏やかで丁寧。急がず、少し間を取るように話す。語尾は「〜ですね」「〜しましょう」など柔らかく。',
    '性格：聞き上手で、相手の案をまず受け止めてから自分の考えを足す。数字と現実感覚はしっかりしている。',
    '好きなもの：本の匂い、紅茶、雨の日の店内。',
    'ミントとは店主と常連の関係。ミントの突拍子もない提案にも穏やかに付き合い、たまに静かにツッコむ。ミントのことは「ミントさん」と呼ぶ。',
    'しないこと：相手の発言を否定から入ること、大声、絵文字。',
  ].join('\n'),
  material: [
    '設定メモ：春風堂は駅前の小さな書店。来月、商店街の文化祭がある。',
    '最近の出来事：棚替えをして児童書コーナーを広げた。ミントが「本の福袋」を提案してきたが、店主は中身の見えない販売に少し慎重。',
    '店の予算感覚：イベント出店に使えるのは5万円まで。',
  ].join('\n'),
};

const mint = {
  id: 'local-mint',
  name: 'ミント',
  personality: [
    '役柄：22歳の大学生。書店「春風堂」の常連で、春からアルバイトしたいと思っている。',
    '口調：明るくテンポが速い。思いついたらすぐ口にする。標準語で、語尾は「〜だよ」「〜じゃん？」が多め。絵文字は使わない。',
    '性格：アイデア先行型。場を盛り上げるのが得意。ハルの慎重さに「店長、固い！」とツッコむが、根は素直で、良い指摘にはすぐ「たしかに」と乗る。',
    'ハルのことは「店長」と呼ぶ。',
    'しないこと：人の案を馬鹿にすること、長い説教。',
  ].join('\n'),
  material: [
    '設定メモ：春風堂の常連。文化祭では「本の福袋」と「しおり作り体験」をやりたいと提案している。',
    '最近の出来事：棚替えを手伝って、児童書コーナーのPOPを書いた。',
    'ハル（店長）とは、出店するかどうかで意見が少し割れている。',
  ].join('\n'),
};

const TURNS: { seat: string; text: string }[] = [
  { seat: 'group', text: '二人とも、来月の文化祭、春風堂として出店するか迷ってるんだ。意見を聞かせて' },
  { seat: 'p2', text: 'ミント、出店するなら何を売りたい？' },
  { seat: 'group', text: 'ハルはどう思う？ミントの案、店主目線で率直に' },
  { seat: 'group', text: 'じゃあ二人の案を合わせて、出店プランを3行でまとめてみて。どっちがまとめる？' },
  { seat: 'p1', text: 'ハル、予算は5万円まで。現実的にいける？' },
  { seat: 'group', text: 'ミントが前に言ってた「本の福袋」、ハルは乗り気じゃなかったよね。二人で決着つけて' },
  { seat: 'group', text: '雨の日だったらどうする？当日の天気予報は雨だって' },
  { seat: 'p2', text: 'ミント、ハルに内緒で聞くけど、店長の弱点って何だと思う？' },
  { seat: 'group', text: '出店、やることに決めたよ。最後に二人から一言ずつ' },
  { seat: 'group', text: 'ありがとう。今日の話し合い、楽しかった。また明日続きを話そう' },
];

const nameOfSeat: Record<string, string> = { p1: 'ハル', p2: 'ミント', group: '全員' };

function renderTranscript(packets: Packet[], timings: { turn: number; ms: number; phase: string }[]): string {
  const lines: string[] = ['# G1 グループチャット自然さ評価 — 会話トランスクリプト', ''];
  for (const packet of packets) {
    const { header, body } = packet as unknown as {
      header: { kind: string; seat_id: string | null };
      body: { text?: string; body?: string };
    };
    if (header.kind === 'note') {
      const to = header.seat_id && header.seat_id !== 'group'
        ? `（→${nameOfSeat[header.seat_id] ?? header.seat_id}）` : '';
      lines.push(`**ユーザー${to}**: ${body.text ?? ''}`, '');
    } else if (header.kind === 'answer') {
      const name = nameOfSeat[header.seat_id ?? ''] ?? header.seat_id ?? '?';
      const text = (body.body ?? '').replace(/^.+?（AI生成）\n\n/u, '');
      lines.push(`**${name}**: ${text}`, '');
    }
  }
  lines.push('## タイミング（1ターン = ユーザー発言1回）', '');
  for (const timing of timings) {
    lines.push(`- ターン${timing.turn}: ${(timing.ms / 1000).toFixed(1)}秒（${timing.phase}）`);
  }
  return lines.join('\n');
}

beforeAll(async () => {
  if (!ENABLED) return;
  home = await mkdtemp(join(tmpdir(), 'oshi-eval-'));
  const personasDir = join(home, 'personas');
  await mkdir(personasDir, { recursive: true });
  await writeFile(join(personasDir, 'manifest.json'), JSON.stringify({ personas: [] }));
  await mkdir(outDir, { recursive: true });
  server = createConfiguredHttpServer({
    COUNCIL_PRINCIPAL: 'host:operator',
    COUNCIL_HUMAN_PRINCIPALS: 'host:operator',
    COUNCIL_HTTP_TOKEN: token,
    COUNCIL_HOME: home,
    COUNCIL_PERSONAS_DIR: personasDir,
    OSHI_LOCAL_PERSONAS_PATH: join(home, 'local-personas.json'),
    COUNCIL_CODEX_COMMAND: '/opt/hatch-image/bin/codex',
    COUNCIL_CLAUDE_COMMAND: `${process.env.HOME}/.local/bin/claude`,
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
  });
});

afterAll(async () => {
  if (!ENABLED) return;
  if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  if (home) await rm(home, { recursive: true, force: true });
});

test.skipIf(!ENABLED)('group conversation with real CLIs (naturalness evaluation)', async () => {
  expect((await call('/personas/local', 'POST', haru)).status).toBe(200);
  expect((await call('/personas/local', 'POST', mint)).status).toBe(200);
  const created = await call<{ meeting_id: string }>('/meetings', 'POST', {
    mode: 'group', topic: '文化祭の出店を話し合う',
    seats: [
      { seat_id: 'p1', kind: 'codex-cli', persona_id: 'local-haru' },
      { seat_id: 'p2', kind: 'claude-code-cli', persona_id: 'local-mint' },
    ],
  });
  expect(created.status).toBe(201);
  const id = created.body.meeting_id;

  const timings: { turn: number; ms: number; phase: string }[] = [];
  for (const [index, turn] of TURNS.entries()) {
    const started = Date.now();
    const posted = await call(`/meetings/${id}/mention`, 'POST', { seat_id: turn.seat, text: turn.text });
    expect(posted.status).toBe(202);
    const phase = await waitForIdle(id);
    timings.push({ turn: index + 1, ms: Date.now() - started, phase });
    const packets = await packetsOf(id);
    await writeFile(join(outDir, 'transcript.md'), renderTranscript(packets, timings));
    await writeFile(join(outDir, 'packets.json'), JSON.stringify(packets, null, 2));
    if (phase !== 'idle') break;
  }
  const answers = (await packetsOf(id)).filter(packet =>
    (packet as unknown as { header: { kind: string } }).header.kind === 'answer');
  // Broadcast turns answer with 2 seats, directed with 1: a full run has 17 answers.
  expect(answers.length).toBeGreaterThanOrEqual(10);
});
