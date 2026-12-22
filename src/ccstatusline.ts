#!/usr/bin/env node
import { getPackageVersion } from './utils/package-version';

// Captured before --config is parsed out of process.argv, so the dev reload
// supervisor can relaunch with exactly the arguments it was started with
const LAUNCH_ARGS = process.argv.slice(2);

const GIT_REVIEW_REFRESH_FLAG = '--refresh-git-review-cache';
const DISPATCHABLE_HOOK_EVENT_NAMES = new Set(['PreToolUse', 'UserPromptSubmit']);

// syncWidgetHooks() builds the configured hook command as `${statusCommand} --hook`.
// When statusCommand is itself a wrapped command (e.g. `bash -c '... ccstatusline'`),
// that concatenation puts --hook outside the wrapper's quotes, so when Claude Code
// executes the already-malformed configured command, the flag never reaches this
// process's argv and the hook payload arrives on the piped-input path instead.
// StatusJSONSchema is a looseObject that accepts this shape too, so without this
// check the hook JSON would render as (garbled) status output.
function isDispatchableHookPayload(data: unknown): boolean {
    if (typeof data !== 'object' || data === null) {
        return false;
    }
    const { hook_event_name: hookEventName, session_id: sessionId } = data as Record<string, unknown>;
    return typeof hookEventName === 'string'
        && DISPATCHABLE_HOOK_EVENT_NAMES.has(hookEventName)
        && typeof sessionId === 'string'
        && sessionId.length > 0;
}

async function readStdin(): Promise<string | null> {
    // Check if stdin is a TTY (terminal) - if it is, there's no piped data
    if (process.stdin.isTTY) {
        return null;
    }

    const chunks: string[] = [];

    try {
        // Use Node.js compatible approach
        if (typeof Bun !== 'undefined') {
            // Bun environment
            const decoder = new TextDecoder();
            for await (const chunk of Bun.stdin.stream()) {
                chunks.push(decoder.decode(chunk));
            }
        } else {
            // Node.js environment
            process.stdin.setEncoding('utf8');
            for await (const chunk of process.stdin) {
                chunks.push(chunk as string);
            }
        }
        return chunks.join('');
    } catch {
        return null;
    }
}

function parseConfigArg(): string | undefined {
    const idx = process.argv.indexOf('--config');
    if (idx === -1)
        return undefined;
    const configPath = process.argv[idx + 1];
    if (!configPath || configPath.startsWith('--')) {
        console.error('--config requires a file path argument');
        process.exit(1);
    }
    process.argv.splice(idx, 2);
    return configPath;
}

async function handleHook(): Promise<void> {
    const input = await readStdin();
    const { handleHookInput } = await import('./utils/hook-handler');
    handleHookInput(input);
}

async function handleGitReviewRefresh(): Promise<boolean> {
    const flagIndex = process.argv.indexOf(GIT_REVIEW_REFRESH_FLAG);
    if (flagIndex === -1) {
        return false;
    }

    const cwd = process.argv[flagIndex + 1];
    const mode = process.argv[flagIndex + 2];
    const lockPath = process.argv[flagIndex + 3];
    if (!cwd || (mode !== 'metadata' && mode !== 'checks') || !lockPath) {
        return true;
    }

    const { refreshGitReviewCacheFromCli } = await import('./utils/git-review-cache');
    refreshGitReviewCacheFromCli(cwd, { includeChecks: mode === 'checks' }, lockPath);
    return true;
}

async function main() {
    // Detached cache refreshes re-enter this executable without reading stdin
    // or loading user settings. This mode intentionally emits no output.
    if (await handleGitReviewRefresh()) {
        return;
    }

    // Print version and exit (#461). Standard CLI behavior, runs before any other mode.
    if (process.argv.includes('--version')) {
        console.log(getPackageVersion());
        process.exit(0);
    }

    // Parse --config before anything else
    const configPath = parseConfigArg();

    // Handle --hook mode (cross-platform hook handler for widgets)
    // Kept before any config/renderer/TUI imports so hook invocations stay minimal.
    if (process.argv.includes('--hook')) {
        await handleHook();
        return;
    }

    // Check if we're in a piped/non-TTY environment first
    if (!process.stdin.isTTY) {
        const input = await readStdin();
        if (input && input.trim() !== '') {
            try {
                const parsed: unknown = JSON.parse(input);

                // A wrapped statusLine command may have dropped --hook before this
                // process saw argv (see isDispatchableHookPayload above). Detect that
                // shape here and dispatch it the same way the explicit --hook mode
                // does, instead of falling through to status validation/rendering.
                if (isDispatchableHookPayload(parsed)) {
                    const { handleHookInput } = await import('./utils/hook-handler');
                    handleHookInput(input);
                    return;
                }

                const { runPipedRender } = await import('./render-entry');
                await runPipedRender(parsed, configPath);
            } catch (error) {
                console.error('Error parsing JSON:', error);
                process.exit(1);
            }
        } else {
            console.error('No input received');
            process.exit(1);
        }
    } else {
        // Interactive mode - run TUI
        // With CCSTATUSLINE_DEV_RELOAD=1 this process only supervises: it runs
        // the TUI in child processes and restarts one whenever ctrl+r asks
        if (process.env.CCSTATUSLINE_DEV_RELOAD === '1') {
            const { getDevReloadMode, superviseDevReload } = await import('./utils/dev-reload');
            if (getDevReloadMode(process.env) === 'supervisor') {
                process.exit(await superviseDevReload(LAUNCH_ARGS));
            }
        }

        const { initConfigPath, loadSettings, saveSettings } = await import('./utils/config');
        initConfigPath(configPath);

        // Remove updatemessage before running TUI
        const settings = await loadSettings();
        if (settings.updatemessage) {
            const { updatemessage, ...newSettings } = settings;
            await saveSettings(newSettings);
        }
        // Imported lazily: the TUI pulls in ink/React/yoga-layout, which the
        // status line render path never touches. Claude Code re-runs this
        // binary every couple of seconds, so keeping that graph off the
        // render path is worth the dynamic import here.
        const { runTUI } = await import('./tui');
        runTUI();
    }
}

void main();
