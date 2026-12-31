import { resolve } from 'node:path';
function permissionGlob(directory) {
    return `${resolve(directory).replace(/\\/gu, '/')}/**`;
}
/**
 * Claude's allow-list makes $OUT the only normal edit target.  Denies are
 * repeated for the skill and staged user material so they stay protected even
 * when a future Claude permission mode grows broader.
 */
export function nuwaClaudeSettings(outDir, nuwaDir, sourceDirs = [], webResearch = false) {
    const outGlob = permissionGlob(outDir);
    const protectedDirs = [nuwaDir, ...sourceDirs, `${outDir}/references/sources`];
    const denied = [...new Set(protectedDirs.flatMap(directory => {
            const glob = permissionGlob(directory);
            return [`Edit(${glob})`, `Write(${glob})`];
        }))];
    return {
        // The CLI account's own hooks (synced plugins) are not part of a skill run,
        // and on Android they fail anyway: they expect a node on PATH.
        disableAllHooks: true,
        permissions: {
            allow: [
                ...(webResearch ? ['WebSearch', 'WebFetch'] : []),
                `Edit(${outGlob})`,
                `Write(${outGlob})`,
                // The skill's documented helper scripts and ordinary output-local file
                // operations are the only Bash capabilities a skill run needs.
                `Bash(python3 ${resolve(nuwaDir, 'scripts').replace(/\\/gu, '/')}/*.py *)`,
                `Bash(* ${outGlob})`,
            ],
            deny: denied,
        },
    };
}
/** One argv policy for device and PC skill runs. Prompts are always stdin. */
export function buildNuwaCliArgs(options) {
    const { provider, outDir, nuwaDir, resumeSessionId, claudePrefix = [], claudeSettingsPath, pythonRuntimeDir, codexModelCatalog } = options;
    const webSearch = `web_search="${options.webResearch ? 'live' : 'disabled'}"`;
    if (provider === 'codex') {
        // The pinned catalog replaces the bundled one, whose code_mode_only tool
        // mode cannot run on Android (no code-mode host beside the binary).
        const catalog = codexModelCatalog ? ['-c', `model_catalog_json=${JSON.stringify(codexModelCatalog)}`] : [];
        const shellEnv = options.codexShellLibraryPath
            ? ['-c', `shell_environment_policy.set.LD_LIBRARY_PATH=${JSON.stringify(options.codexShellLibraryPath)}`]
            : [];
        // Android cannot provide Codex's bubblewrap sandbox (no bwrap binary in
        // the bundle and user namespaces are denied to app processes; verified on
        // device: "error building bubblewrap command: Permission denied"), so the
        // skill runs unsandboxed like the Claude path already does.
        if (resumeSessionId) {
            return [
                'exec', 'resume', resumeSessionId,
                '--json', '--skip-git-repo-check',
                '-c', 'sandbox_mode="danger-full-access"',
                '-c', webSearch,
                ...catalog,
                ...shellEnv,
                '-',
            ];
        }
        return [
            'exec', '--json', '--skip-git-repo-check', '-s', 'danger-full-access', '-C', outDir,
            ...(pythonRuntimeDir ? ['--add-dir', pythonRuntimeDir] : []),
            '-c', webSearch,
            ...catalog,
            ...shellEnv,
            '-',
        ];
    }
    return [
        ...claudePrefix,
        ...(resumeSessionId ? ['--resume', resumeSessionId] : []),
        '-p', '--output-format', 'stream-json', '--verbose',
        '--permission-mode', 'acceptEdits',
        ...(options.webResearch ? ['--allowedTools', 'WebSearch,WebFetch'] : ['--disallowedTools', 'WebSearch,WebFetch']),
        // OUT is cwd; only the read-only skill tree needs an additional directory.
        '--add-dir', nuwaDir,
        ...(claudeSettingsPath ? ['--settings', claudeSettingsPath] : []),
    ];
}
