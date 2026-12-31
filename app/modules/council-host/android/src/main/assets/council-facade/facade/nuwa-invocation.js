import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { createCliEnvironment } from './drivers/cli-env.js';
import { startClaudeProxy, startCodexProxy } from './drivers/claude.js';
import { withCouncilPythonEnvironment } from './drivers/python-env.js';
import { codexCatalogArgs } from './drivers/index.js';
import { nuwaPrompt } from './nuwa.js';
import { buildNuwaCliArgs as buildSkillCliArgs, nuwaClaudeSettings } from './nuwa-cli.js';
export function outputLanguageDirective(language = 'ja') {
    if (language === 'ja') {
        return '出力は日本語。SKILL.md、references/casebook.md、references/voice.md、research notes を含むすべての人格出力は、見出しを含めて日本語で書くこと。必要最小限の短い引用は原資料の言語のまま逐語で保持すること。';
    }
    return `Write all persona output files, including headings and research notes, in ${language}; keep only necessary short quotations verbatim in their source language.`;
}
function claudePrefix(config) {
    const args = config.args ?? [];
    // The Android Claude bundle invokes musl's loader before the CLI executable.
    if (args[0] === '--library-path' && args.length >= 3)
        return [...args.slice(0, 3)];
    return [];
}
/**
 * Arguments verified against the bundled CLI release notes/help during integration:
 * Codex 0.134: exec, resume, --json, -s, -C, --add-dir and -c.
 * Claude 2.1.331: -p, --resume, --output-format stream-json, --verbose,
 * --disallowedTools, --add-dir and --permission-mode.
 * The physical Android binaries are not executable on this Windows checkout;
 * device packaging should retain this documented verification point.
 */
export function buildNuwaCliArgs(kind, out, skillDir, resumeSessionId, config = { kind }, pythonRuntimeDir, webResearch = false) {
    return buildSkillCliArgs({
        provider: kind, outDir: out, nuwaDir: skillDir, resumeSessionId,
        pythonRuntimeDir, webResearch,
        ...(kind === 'codex' && config.codexModelCatalog ? { codexModelCatalog: config.codexModelCatalog } : {}),
        ...(kind === 'codex' ? { codexShellLibraryPath: (config.env ?? process.env).COUNCIL_PYTHON_LD_LIBRARY_PATH } : {}),
        claudePrefix: kind === 'claude' ? claudePrefix(config) : undefined,
        ...(kind === 'claude' ? { claudeSettingsPath: join(out, '.nuwa-wrapper-claude-settings.json') } : {}),
    });
}
/**
 * Shared, shell-free invocation plan for the device runner and PC evaluator.
 * It intentionally has no proxy lifecycle: the device runner adds its existing
 * authenticated proxy just before spawn, while the evaluator can use this plan
 * directly with its signed-in local CLI.
 */
export function buildNuwaInvocation(options) {
    const config = options.config ?? { kind: options.provider };
    const env = withCouncilPythonEnvironment(createCliEnvironment({
        ...(config.env ?? process.env),
        NUWA: options.nuwaDir,
        OUT: options.draftDir,
        WEB_SEARCH: options.target.webResearch ? 'enabled' : 'disabled',
    }));
    return {
        command: config.command ?? (options.provider === 'codex' ? 'codex' : 'claude'),
        args: buildNuwaCliArgs(options.provider, options.draftDir, options.nuwaDir, options.resumeSessionId, config, options.pythonRuntimeDir, options.target.webResearch === true),
        cwd: options.draftDir,
        env,
        prompt: [
            nuwaPrompt(options.target, options.draftDir, options.resumeSessionId !== undefined),
            outputLanguageDirective(options.target.outputLanguage ?? 'ja'),
            ...(options.prompt ? [options.prompt] : []),
        ].join('\n'),
    };
}
function sessionFromJson(line) {
    try {
        const parsed = JSON.parse(line);
        if (parsed === null || typeof parsed !== 'object')
            return {};
        const record = parsed;
        const sessionId = typeof record.thread_id === 'string' ? record.thread_id :
            typeof record.session_id === 'string' ? record.session_id : undefined;
        const text = typeof record.result === 'string' ? record.result :
            typeof record.text === 'string' ? record.text : undefined;
        return { ...(sessionId === undefined ? {} : { sessionId }), ...(text === undefined ? {} : { text }) };
    }
    catch {
        return { text: line };
    }
}
function startSignal(child) {
    return () => {
        if (child.exitCode !== null)
            return;
        child.kill('SIGTERM');
        setTimeout(() => {
            if (child.exitCode === null)
                child.kill('SIGKILL');
        }, 5000).unref();
    };
}
/** Spawn a long-lived Nuwa CLI without a shell. Output is persisted by the caller. */
export async function startNuwaInvocation(options) {
    const { config, out, skillDir, target, resumeSessionId, transcriptPath, onOutput } = options;
    mkdirSync(resolve(out, 'transcripts'), { recursive: true });
    const plan = buildNuwaInvocation({
        provider: config.kind,
        draftDir: out,
        nuwaDir: skillDir,
        target,
        ...(resumeSessionId ? { resumeSessionId } : {}),
        ...(options.prompt ? { prompt: options.prompt } : {}),
        config,
    });
    const baseEnv = plan.env;
    if (config.kind === 'claude') {
        writeFileSync(join(out, '.nuwa-wrapper-claude-settings.json'), `${JSON.stringify(nuwaClaudeSettings(out, skillDir, [], target.webResearch === true), null, 2)}\n`, 'utf8');
    }
    const launcherEnv = config.kind === 'codex' ? config.codexLauncherEnv : config.claudeLauncherEnv;
    const launcher = launcherEnv
        ? await (config.kind === 'codex' ? startCodexProxy : startClaudeProxy)(createCliEnvironment({ ...baseEnv, ...launcherEnv }), 30_000)
        : undefined;
    const child = spawn(plan.command, plan.args, {
        cwd: out,
        env: launcher?.env ?? baseEnv,
        stdio: 'pipe',
        shell: false,
    });
    let cancelled = false;
    let sessionId;
    let finalMessage = '';
    const emit = (chunk) => {
        const text = chunk.toString('utf8');
        appendFileSync(transcriptPath, text, 'utf8');
        for (const line of text.split(/\r?\n/u)) {
            if (!line)
                continue;
            const parsed = sessionFromJson(line);
            if (parsed.sessionId)
                sessionId = parsed.sessionId;
            if (parsed.text)
                finalMessage = parsed.text;
            onOutput?.(line);
        }
    };
    child.stdout.on('data', emit);
    child.stderr.on('data', emit);
    child.stdin.end(plan.prompt, 'utf8');
    const cancelChild = startSignal(child);
    return {
        cancel() {
            cancelled = true;
            cancelChild();
        },
        result: new Promise((resolveResult, reject) => {
            child.once('error', error => {
                launcher?.stop();
                reject(error);
            });
            child.once('close', code => {
                launcher?.stop();
                resolveResult({
                    ...(sessionId === undefined ? {} : { sessionId }),
                    finalMessage,
                    exitCode: code,
                    cancelled,
                });
            });
        }),
    };
}
/**
 * Invoke a signed-in on-device CLI for a wrapper compare/review/assemble step.
 * Unlike the skill runner, the response is captured and the wrapper writes it to
 * its declared output path, so the model receives no authority over candidates.
 */
export async function startWrapperModelInvocation(options) {
    const { config, out, prompt, transcriptPath, onOutput } = options;
    mkdirSync(resolve(out, 'transcripts'), { recursive: true });
    const baseEnv = withCouncilPythonEnvironment(createCliEnvironment({ ...(config.env ?? process.env), WEB_SEARCH: 'disabled' }));
    const launcherEnv = config.kind === 'codex' ? config.codexLauncherEnv : config.claudeLauncherEnv;
    const launcher = launcherEnv
        ? await (config.kind === 'codex' ? startCodexProxy : startClaudeProxy)(createCliEnvironment({ ...baseEnv, ...launcherEnv }), 30_000)
        : undefined;
    const command = config.command ?? (config.kind === 'codex' ? 'codex' : 'claude');
    const args = config.kind === 'codex'
        ? ['exec', '--json', '--skip-git-repo-check', '-s', 'danger-full-access', '-C', out, '-c', 'web_search="disabled"', ...codexCatalogArgs(config), '-']
        : [...claudePrefix(config), '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--disallowedTools', 'WebSearch,WebFetch'];
    const child = spawn(command, args, { cwd: out, env: launcher?.env ?? baseEnv, stdio: 'pipe', shell: false });
    let cancelled = false;
    let sessionId;
    let finalMessage = '';
    const emit = (chunk) => {
        const text = chunk.toString('utf8');
        appendFileSync(transcriptPath, text, 'utf8');
        for (const line of text.split(/\r?\n/u)) {
            if (!line)
                continue;
            const parsed = sessionFromJson(line);
            if (parsed.sessionId)
                sessionId = parsed.sessionId;
            if (parsed.text)
                finalMessage = parsed.text;
            onOutput?.(line);
        }
    };
    child.stdout.on('data', emit);
    child.stderr.on('data', emit);
    child.stdin.end(prompt, 'utf8');
    const cancelChild = startSignal(child);
    return {
        cancel() { cancelled = true; cancelChild(); },
        result: new Promise((resolveResult, reject) => {
            child.once('error', error => { launcher?.stop(); reject(error); });
            child.once('close', code => {
                launcher?.stop();
                resolveResult({ ...(sessionId ? { sessionId } : {}), finalMessage, exitCode: code, cancelled });
            });
        }),
    };
}
