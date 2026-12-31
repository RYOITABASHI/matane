import { expect, test } from 'vitest';
import { claudeToolEnvironment, withCouncilPythonEnvironment } from '../src/drivers/python-env.js';

test('puts the bundled Python bin directory first and sets UTF-8 defaults', () => {
  const env = withCouncilPythonEnvironment({
    PATH: '/system/bin:/vendor/bin', LD_LIBRARY_PATH: '/data/files/council-node-linker',
    COUNCIL_PYTHON_BIN_DIR: '/data/files/council-bin',
    COUNCIL_PYTHON_LD_LIBRARY_PATH: '/data/files/council-python-linker',
    PYTHONHOME: '/data/files/council-python/home',
  });
  expect(env.PATH).toBe('/data/files/council-bin:/system/bin:/vendor/bin');
  expect(env.LD_LIBRARY_PATH).toBe('/data/files/council-python-linker:/data/files/council-node-linker');
  expect(env.PYTHONDONTWRITEBYTECODE).toBe('1');
  expect(env.PYTHONIOENCODING).toBe('utf-8');
  expect(env.PYTHONHOME).toBe('/data/files/council-python/home');
});

test('does not alter environments without a bundled Python directory', () => {
  expect(withCouncilPythonEnvironment({ PATH: '/system/bin' })).toEqual({ PATH: '/system/bin' });
});

test('gives Claude Code tools the bundled bash and the Python linker directory', () => {
  expect(claudeToolEnvironment({
    COUNCIL_PYTHON_BIN_DIR: '/data/files/council-bin',
    COUNCIL_PYTHON_LD_LIBRARY_PATH: '/data/files/council-python-linker',
    LD_LIBRARY_PATH: '/data/files/council-node-linker',
  })).toEqual({
    SHELL: '/data/files/council-bin/bash', CLAUDE_CODE_SHELL: '/data/files/council-bin/bash',
    LD_LIBRARY_PATH: '/data/files/council-python-linker',
  });
  expect(claudeToolEnvironment({ PATH: '/system/bin' })).toEqual({});
});
