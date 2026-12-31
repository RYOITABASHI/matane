import assert from 'node:assert/strict';
import { test } from 'node:test';
import { talkRows, talkTimeLabel } from '../src/talks.ts';

const local = (id, name) => ({ id, name, colorIndex: 1, personality: `\n${name}の考え方\n二行目`, material: '', materialDeclaredOwn: false });
const meeting = (meeting_id, persona_id, updated_at, mode = 'friend') =>
  ({ meeting_id, topic: '', meeting_state: 'open', created_at: '2026-01-01T00:00:00Z', updated_at, seat_ids: [], mode, persona_id });

test('lists each persona once by its latest conversation, with groups, newest first', () => {
  const locals = [local('local-a', '坂本龍馬'), local('local-b', '勝海舟'), local('local-c', '会話なし')];
  const meetings = [
    meeting('m1', 'local-a', '2026-12-01T00:00:00Z'),
    meeting('m2', 'local-a', '2026-12-20T00:00:00Z'),
    meeting('m3', 'local-b', '2026-12-10T00:00:00Z'),
    meeting('g1', undefined, '2026-12-25T00:00:00Z', 'group'),
  ];
  const groups = [{ meetingId: 'g1', name: '幕末', created_at: '2026-12-02T00:00:00Z',
    members: [{ personaId: 'local-a', seatId: 's1', kind: 'codex-cli' }, { personaId: 'local-b', seatId: 's2', kind: 'codex-cli' }] }];
  const rows = talkRows(meetings, locals, groups);
  assert.deepEqual(rows.map(row => [row.key, row.updatedAt]), [
    ['group:g1', '2026-12-25T00:00:00Z'],
    ['friend:local-a', '2026-12-20T00:00:00Z'],
    ['friend:local-b', '2026-12-10T00:00:00Z'],
  ]);
  assert.equal(rows[0].subtitle, '坂本龍馬・勝海舟');
  assert.equal(rows[0].initials, '坂勝');
  assert.equal(rows[1].subtitle, '坂本龍馬の考え方');
});

test('leaves out blocked personas and the groups they sit in', () => {
  const locals = [local('local-a', 'A'), local('local-b', 'B')];
  const groups = [{ meetingId: 'g1', name: 'G', created_at: '2026-12-02T00:00:00Z',
    members: [{ personaId: 'local-a', seatId: 's1', kind: 'codex-cli' }, { personaId: 'local-b', seatId: 's2', kind: 'codex-cli' }] }];
  const rows = talkRows([meeting('m1', 'local-a', '2026-12-01T00:00:00Z'), meeting('m2', 'local-b', '2026-12-02T00:00:00Z')],
    locals, groups, ['local-b']);
  assert.deepEqual(rows.map(row => row.key), ['friend:local-a']);
});

test('time labels: today, yesterday, this year, earlier', () => {
  const now = new Date(2026, 11, 30, 18, 0);
  assert.equal(talkTimeLabel(new Date(2026, 11, 30, 9, 5).toISOString(), now), '09:05');
  assert.equal(talkTimeLabel(new Date(2026, 11, 29, 23, 0).toISOString(), now), '昨日');
  assert.equal(talkTimeLabel(new Date(2026, 2, 14).toISOString(), now), '3/14');
  assert.equal(talkTimeLabel(new Date(2025, 2, 14).toISOString(), now), '2025/3/14');
  assert.equal(talkTimeLabel('not a date', now), '');
});
