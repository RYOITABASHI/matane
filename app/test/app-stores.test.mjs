import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import storage from '@test/storage';

import {
  ageOf, loadReports, normalizeBirthYearMonth, saveReport, updateProductState,
} from '../src/product.ts';
import {
  loadLocalPersonas, saveLocalPersona, seatKindOf,
} from '../src/localPersonas.ts';
import { loadGroups, saveGroup } from '../src/groups.ts';
import { loadNuwaCreateDraft, saveNuwaCreateDraft } from '../src/nuwa-create-draft.ts';

beforeEach(() => storage.clear());

function withTimeout(promise, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out`)), 250)),
  ]);
}

test('product age validation uses the real normalization and validator', () => {
  assert.equal(normalizeBirthYearMonth('２００８－０４'), '2008-04');
  assert.equal(normalizeBirthYearMonth('2008ー04'), '2008-04');
  assert.equal(ageOf(' 2008-04 '), 18);
});

test('product queued state writes resolve and preserve concurrent order', async () => {
  await withTimeout(updateProductState({ onboarding: { birthYearMonth: '2000-01', agreedAt: 'a' } }), 'product write');
  const reports = [
    { id: 'first', category: 'other', detail: '', created_at: '1' },
    { id: 'second', category: 'other', detail: '', created_at: '2' },
  ];
  await withTimeout(Promise.all(reports.map(saveReport)), 'report writes');
  assert.deepEqual((await loadReports()).map(report => report.id), ['first', 'second']);
});

test('local persona queued writes resolve and preserve concurrent order', async () => {
  const persona = name => ({
    id: `local-${name}`, name, colorIndex: 0, personality: '', material: '',
    materialDeclaredOwn: false, created_at: name,
  });
  await withTimeout(Promise.all([saveLocalPersona(persona('first')), saveLocalPersona(persona('second'))]), 'persona writes');
  assert.deepEqual((await loadLocalPersonas()).map(item => item.name), ['first', 'second']);
});

test('group queued writes resolve and preserve concurrent order', async () => {
  const group = name => ({ meetingId: `meeting-${name}`, name, members: [], created_at: name });
  await withTimeout(Promise.all([saveGroup(group('first')), saveGroup(group('second'))]), 'group writes');
  assert.deepEqual((await loadGroups()).map(item => item.name), ['first', 'second']);
});


test('Nuwa create drafts round-trip, and legacy Claude or two-AI snapshots restore as Codex drafts', async () => {
  const draft = {
    id: 'draft', name: 'Fixture', focus: '', tier: '标准', seat: 'codex',
    colorIndex: 0, materials: [], created_at: '2026-12-05T00:00:00Z',
  };
  await saveNuwaCreateDraft(draft);
  assert.deepEqual(await loadNuwaCreateDraft(), draft);

  for (const legacy of [
    { ...draft, seat: 'claude', mode: 'dual-verification' },
    { ...draft, seat: 'claude', cross_distill: true },
  ]) {
    await storage.setItem('oshi.nuwaCreateDraft', JSON.stringify(legacy));
    assert.deepEqual(await loadNuwaCreateDraft(), draft);
  }
});

test('personas saved with the retired Claude seat still load and chat through Codex', async () => {
  const legacy = {
    id: 'legacy', name: 'Legacy', colorIndex: 0, personality: 'p', material: '', materialDeclaredOwn: false,
    seatKind: 'claude-code-cli', cross_distill: true, created_at: '2026-12-01T00:00:00Z',
  };
  await storage.setItem('oshi.localPersonas', JSON.stringify([legacy]));
  const [loaded] = await loadLocalPersonas();
  assert.equal(loaded?.id, 'legacy');
  assert.equal(seatKindOf(loaded), 'codex-cli');
});

test('a saved-ID lookup distinguishes confirmed absence from retryable HTTP and transport failures', async t => {
  const { findNuwaDraft } = await import('../src/api.ts');
  const requests = [];
  const history = { id: 'historical', phase: '验证', status: 'completed', cross_distill: true, failures: {} };
  const replies = [
    () => new Response(JSON.stringify({ code: 'unauthorized' }), { status: 401 }),
    () => new Response(JSON.stringify({ code: 'server_error' }), { status: 500 }),
    () => new Response('invalid json'),
    () => { throw new TypeError('offline'); },
    () => new Response(JSON.stringify(history)),
    () => new Response(JSON.stringify({ code: 'not_found' }), { status: 404 }),
  ];
  t.mock.method(globalThis, 'fetch', async (url, { method }) => {
    requests.push({ url, method });
    return replies.shift()();
  });
  const lookup = () => findNuwaDraft('http://fixture.invalid', 'fixture', history.id);

  for (const expected of ['unauthorized', 'http', 'http', 'unreachable']) {
    await assert.rejects(lookup, { kind: expected });
  }
  assert.deepEqual(await lookup(), history);
  assert.equal(await lookup(), undefined);
  assert.deepEqual(requests, Array.from({ length: 6 }, () => ({
    url: 'http://fixture.invalid/nuwa/drafts/historical', method: 'GET',
  })));
});

test('rejected historical redistill preserves a different pending Create draft byte for byte', async t => {
  const { redistillNuwaCreateDraft } = await import('../src/nuwa-create-draft.ts');
  const key = 'oshi.nuwaCreateDraft';
  const pending = '{ "id": "pending", "name": "Unrelated form", "focus": "Notes", "tier": "深度", "seat": "claude", "mode": "dual-verification", "colorIndex": 0, "materials": [], "created_at": "original" }';
  await storage.setItem(key, pending);

  t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(url, 'http://fixture.invalid/nuwa/drafts/historical/redistill');
    assert.equal(request.method, 'POST');
    return new Response(JSON.stringify({ code: 'invalid_state' }), { status: 409 });
  });

  await assert.rejects(redistillNuwaCreateDraft('http://fixture.invalid', 'fixture', {
    id: 'historical', name: 'Historical', focus: '', tier: '标准', seat: 'codex',
    colorIndex: 1, materials: [], created_at: 'historical',
  }), { status: 409, code: 'invalid_state' });
  assert.equal(await storage.getItem(key), pending);
});

test('a successful redistill runs on Codex and saves the draft for the Create screen', async t => {
  const { redistillNuwaCreateDraft } = await import('../src/nuwa-create-draft.ts');
  const draft = {
    id: 'single', name: 'Single', focus: '', tier: '标准', seat: 'codex',
    colorIndex: 1, materials: [], created_at: 'created',
  };
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    bodies.push(JSON.parse(request.body));
    return new Response(JSON.stringify({ id: 'single', phase: '定题', failures: {} }));
  });

  await redistillNuwaCreateDraft('http://fixture.invalid', 'fixture', draft);
  assert.deepEqual(bodies, [{ kind: 'codex' }]);
  assert.deepEqual(await loadNuwaCreateDraft(), draft);
});
