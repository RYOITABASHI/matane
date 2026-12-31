import { expect, test } from 'vitest';
import { buildNuwaCliArgs, nuwaClaudeSettings } from '../src/nuwa-cli.js';
import { nuwaPrompt } from '../src/nuwa.js';

const base = { outDir: '/out', nuwaDir: '/nuwa' };

test('web research stays off unless the draft asks for it', () => {
  expect(buildNuwaCliArgs({ ...base, provider: 'codex' })).toContain('web_search="disabled"');
  expect(buildNuwaCliArgs({ ...base, provider: 'codex', resumeSessionId: 's' })).toContain('web_search="disabled"');
  const claude = buildNuwaCliArgs({ ...base, provider: 'claude' });
  expect(claude.slice(claude.indexOf('--disallowedTools'), claude.indexOf('--disallowedTools') + 2))
    .toEqual(['--disallowedTools', 'WebSearch,WebFetch']);
  expect(nuwaClaudeSettings('/out', '/nuwa').permissions.allow).not.toContain('WebSearch');
  expect(nuwaPrompt({ name: 'X', focus: 'f', tier: '快速' }, '/out')).toContain('外部取得は絶対に使わない');
});

test('a web research draft lets both CLIs search and tells the skill how', () => {
  expect(buildNuwaCliArgs({ ...base, provider: 'codex', webResearch: true })).toContain('web_search="live"');
  expect(buildNuwaCliArgs({ ...base, provider: 'codex', webResearch: true, resumeSessionId: 's' })).toContain('web_search="live"');
  const claude = buildNuwaCliArgs({ ...base, provider: 'claude', webResearch: true });
  expect(claude).not.toContain('--disallowedTools');
  expect(claude.slice(claude.indexOf('--allowedTools'), claude.indexOf('--allowedTools') + 2))
    .toEqual(['--allowedTools', 'WebSearch,WebFetch']);
  expect(nuwaClaudeSettings('/out', '/nuwa', [], true).permissions.allow).toEqual(expect.arrayContaining(['WebSearch', 'WebFetch']));
  const prompt = nuwaPrompt({ name: 'X', focus: 'f', tier: '快速', webResearch: true }, '/out');
  expect(prompt).toContain('Web で調査');
  expect(prompt).toContain('歴史上の人物としては作成できません');
  expect(prompt).not.toContain('只用我给的素材');
});

test('a living subject is researched from public statements only, without stopping', () => {
  const prompt = nuwaPrompt({ name: 'X', focus: 'f', tier: '快速', webResearch: true, subject: 'living' }, '/out');
  expect(prompt).toContain('公に発信した言葉');
  expect(prompt).toContain('ゴシップ');
  expect(prompt).not.toContain('作成できません');
});

test('skill runs do not execute the CLI account hooks', () => {
  expect(nuwaClaudeSettings('/out', '/nuwa').disableAllHooks).toBe(true);
});
