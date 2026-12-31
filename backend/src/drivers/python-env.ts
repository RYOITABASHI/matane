export function withCouncilPythonEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...source };
  const bin = env.COUNCIL_PYTHON_BIN_DIR;
  if (!bin) return env;
  env.PYTHONDONTWRITEBYTECODE ??= '1';
  env.PYTHONIOENCODING ??= 'utf-8';
  env.PATH = [bin, env.PATH].filter(Boolean).join(':');
  const linker = env.COUNCIL_PYTHON_LD_LIBRARY_PATH;
  if (linker) env.LD_LIBRARY_PATH = [linker, env.LD_LIBRARY_PATH].filter(Boolean).join(':');
  return env;
}

/**
 * Environment for the tools Claude Code runs. Its Bash tool accepts only a bash/zsh path and
 * Android ships neither, so the host links the APK's Termux bash next to python3; both need the
 * bundled linker directory. The Claude binary itself is started through musl's loader with an
 * explicit --library-path, so LD_LIBRARY_PATH only reaches its child commands.
 */
export function claudeToolEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const bin = source.COUNCIL_PYTHON_BIN_DIR;
  if (!bin) return {};
  const bash = `${bin}/bash`;
  const linker = source.COUNCIL_PYTHON_LD_LIBRARY_PATH;
  return { SHELL: bash, CLAUDE_CODE_SHELL: bash, ...(linker ? { LD_LIBRARY_PATH: linker } : {}) };
}
