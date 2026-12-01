import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { z } from 'zod';

import type { ClaudeSettings } from '../types/ClaudeSettings';
import type { RenderContext } from '../types/RenderContext';
import {
    SettingsSchema,
    type InstallationMetadata,
    type Settings
} from '../types/Settings';

import {
    getConfigPath,
    isCustomConfigPath,
    resolveConfigPath,
    saveInstallationMetadata
} from './config';
import { getCommandResolutionPaths } from './global-command-resolution';

// Re-export for backward compatibility
export type { ClaudeSettings };

// Use fs.promises directly
const readFile = fs.promises.readFile;
const writeFile = fs.promises.writeFile;
const mkdir = fs.promises.mkdir;
const stat = fs.promises.stat;
const unlink = fs.promises.unlink;

export const CCSTATUSLINE_COMMANDS = {
    AUTO_NPX: 'npx -y ccstatusline@latest',
    AUTO_BUNX: 'bunx -y ccstatusline@latest',
    GLOBAL: 'ccstatusline',
    // Backward-compatible names for existing callers/tests.
    NPM: 'npx -y ccstatusline@latest',
    BUNX: 'bunx -y ccstatusline@latest',
    SELF_MANAGED: 'ccstatusline'
};

export const PINNED_INSTALL_COMMANDS = {
    NPM: (version: string) => `npm install -g ccstatusline@${version}`,
    BUN: (version: string) => `bun add -g ccstatusline@${version}`
};

export type StatusLineCommandMode = 'auto-npx' | 'auto-bunx' | 'global';

export interface InstallStatusLineOptions {
    commandMode: StatusLineCommandMode;
    supportsRefreshInterval?: boolean;
    installationMetadata?: InstallationMetadata;
}

export interface PackageCommandAvailability {
    npm: boolean;
    npx: boolean;
    bun: boolean;
    bunx: boolean;
}

export function isKnownCommand(command: string): boolean {
    const prefixes = [CCSTATUSLINE_COMMANDS.AUTO_NPX, CCSTATUSLINE_COMMANDS.AUTO_BUNX, CCSTATUSLINE_COMMANDS.GLOBAL];
    // Also match local development commands (e.g., "bun run /path/to/ccstatusline.ts")
    return prefixes.some(prefix => command === prefix || command.startsWith(`${prefix} --config `))
        || /(?:^|[\s"'\\/])ccstatusline\.ts(?=$|[\s"'])/.test(command);
}

function needsQuoting(filePath: string): boolean {
    if (process.platform === 'win32') {
        // cmd.exe-safe set of characters that require quoting.
        return /[\s&()<>|^"]/.test(filePath);
    }

    return /[\s()[\];&#|'"\\$`]/.test(filePath);
}

function quotePathIfNeeded(filePath: string): string {
    if (!needsQuoting(filePath)) {
        return filePath;
    }

    if (process.platform === 'win32') {
        return `"${filePath.replace(/"/g, '""')}"`;
    }

    return `'${filePath.replace(/'/g, '\'\\\'\'')}'`;
}

/**
 * Determines the Claude config directory, checking CLAUDE_CONFIG_DIR environment variable first,
 * then falling back to the default ~/.claude directory.
 */
export function getClaudeConfigDir(): string {
    const envConfigDir = process.env.CLAUDE_CONFIG_DIR;

    if (envConfigDir) {
        try {
            // Validate that the path is absolute and reasonable
            const resolvedPath = path.resolve(envConfigDir);

            // Check if directory exists or can be created
            if (fs.existsSync(resolvedPath)) {
                const stats = fs.statSync(resolvedPath);
                if (stats.isDirectory()) {
                    return resolvedPath;
                }
            } else {
                // Directory doesn't exist yet, but we can try to use it
                // (mkdir will be called later when saving)
                return resolvedPath;
            }
        } catch {
            // Fall through to default on any error
        }
    }

    // Default fallback
    return path.join(os.homedir(), '.claude');
}

/**
 * Gets the full path to Claude Code's .claude.json account state file.
 *
 * Claude Code stores this as a sibling of the default ~/.claude directory, but
 * inside CLAUDE_CONFIG_DIR when a valid config directory override is active.
 */
export function getClaudeJsonPath(): string {
    const configDir = getClaudeConfigDir();
    const envConfigDir = process.env.CLAUDE_CONFIG_DIR;

    if (envConfigDir && configDir === path.resolve(envConfigDir)) {
        return path.join(configDir, '.claude.json');
    }

    return path.join(path.dirname(configDir), '.claude.json');
}

/**
 * Gets the full path to the Claude settings.json file.
 */
export function getClaudeSettingsPath(): string {
    return path.join(getClaudeConfigDir(), 'settings.json');
}

async function removeIfExists(filePath: string): Promise<void> {
    try {
        await unlink(filePath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error;
        }
    }
}

/**
 * Creates a backup of the current Claude settings file.
 */
async function backupClaudeSettings(suffix = '.bak'): Promise<string | null> {
    const settingsPath = getClaudeSettingsPath();
    const backupPath = settingsPath + suffix;
    try {
        if (fs.existsSync(settingsPath)) {
            const content = await readFile(settingsPath, 'utf-8');
            // The backup holds the same secrets (env, apiKeyHelper) as the
            // settings, so it gets their permissions. It's recreated because
            // an existing file keeps its own permissions when overwritten.
            const mode = (await stat(settingsPath)).mode & 0o777;
            await removeIfExists(backupPath);
            await writeFile(backupPath, content, { encoding: 'utf-8', mode });
            return backupPath;
        }
    } catch (error) {
        console.error('Failed to backup Claude settings:', error);
    }

    return null;
}

interface LoadClaudeSettingsOptions { logErrors?: boolean }

export function loadClaudeSettingsSync(options: LoadClaudeSettingsOptions = {}): ClaudeSettings {
    const { logErrors = true } = options;
    const settingsPath = getClaudeSettingsPath();

    // File doesn't exist - return empty object
    if (!fs.existsSync(settingsPath)) {
        return {};
    }

    try {
        const content = fs.readFileSync(settingsPath, 'utf-8');
        return JSON.parse(content) as ClaudeSettings;
    } catch (error) {
        if (logErrors) {
            console.error('Failed to load Claude settings:', error);
        }
        throw error;
    }
}

export async function loadClaudeSettings(options: LoadClaudeSettingsOptions = {}): Promise<ClaudeSettings> {
    const { logErrors = true } = options;
    const settingsPath = getClaudeSettingsPath();

    // File doesn't exist - return empty object
    if (!fs.existsSync(settingsPath)) {
        return {};
    }

    try {
        const content = await readFile(settingsPath, 'utf-8');
        return JSON.parse(content) as ClaudeSettings;
    } catch (error) {
        if (logErrors) {
            console.error('Failed to load Claude settings:', error);
        }
        throw error;
    }
}

export async function saveClaudeSettings(
    settings: ClaudeSettings
): Promise<void> {
    const settingsPath = getClaudeSettingsPath();
    const dir = path.dirname(settingsPath);

    // Backup settings before overwriting
    await backupClaudeSettings();

    await mkdir(dir, { recursive: true });
    await writeFile(settingsPath, JSON.stringify(settings, null, 2), 'utf-8');
}

export async function isInstalled(): Promise<boolean> {
    let settings: ClaudeSettings;

    try {
        settings = await loadClaudeSettings({ logErrors: false });
    } catch {
        return false; // Can't determine if installed, assume not
    }
    const command = settings.statusLine?.command ?? '';

    return (
        isKnownCommand(command)
        && (settings.statusLine?.padding === 0
            || settings.statusLine?.padding === undefined)
    );
}

function isExecutableAvailable(executable: string): boolean {
    if (process.platform !== 'win32') {
        return getCommandResolutionPaths(executable).length > 0;
    }

    try {
        execSync(`where ${executable}`, { stdio: 'ignore', windowsHide: true });
        return true;
    } catch {
        return false;
    }
}

export function isNpmAvailable(): boolean {
    return isExecutableAvailable('npm');
}

export function isNpxAvailable(): boolean {
    return isExecutableAvailable('npx');
}

export function isBunAvailable(): boolean {
    return isExecutableAvailable('bun');
}

export function isBunxAvailable(): boolean {
    return isExecutableAvailable('bunx');
}

export function getPackageCommandAvailability(): PackageCommandAvailability {
    return {
        npm: isNpmAvailable(),
        npx: isNpxAvailable(),
        bun: isBunAvailable(),
        bunx: isBunxAvailable()
    };
}

export function getClaudeCodeVersion(): string | null {
    try {
        const output = execSync('claude --version', {
            encoding: 'utf-8',
            stdio: ['pipe', 'pipe', 'ignore'],
            timeout: 5000,
            windowsHide: true
        }).trim();
        // Output is like "2.1.97 (Claude Code)" — extract the version number
        const match = /^(\d+\.\d+\.\d+)/.exec(output);
        return match?.[1] ?? null;
    } catch {
        return null;
    }
}

export function isClaudeCodeVersionAtLeast(minVersion: string): boolean {
    const version = getClaudeCodeVersion();
    if (!version) {
        return false;
    }

    const current = version.split('.').map(Number);
    const minimum = minVersion.split('.').map(Number);

    for (let i = 0; i < 3; i++) {
        const c = current[i] ?? 0;
        const m = minimum[i] ?? 0;
        if (c > m) {
            return true;
        }
        if (c < m) {
            return false;
        }
    }

    return true; // equal
}

function buildCommand(baseCommand: string): string {
    if (isCustomConfigPath()) {
        return `${baseCommand} --config ${quotePathIfNeeded(getConfigPath())}`;
    }
    return baseCommand;
}

export function getBaseCommandForMode(commandMode: StatusLineCommandMode): string {
    switch (commandMode) {
        case 'auto-npx':
            return CCSTATUSLINE_COMMANDS.AUTO_NPX;
        case 'auto-bunx':
            return CCSTATUSLINE_COMMANDS.AUTO_BUNX;
        case 'global':
            return CCSTATUSLINE_COMMANDS.GLOBAL;
    }
}

export function buildStatusLineCommand(commandMode: StatusLineCommandMode): string {
    return buildCommand(getBaseCommandForMode(commandMode));
}

// Whether the backslash at index escapes the next character: outside quotes it
// escapes any, inside double quotes only those the shell would otherwise read
function escapesNextCharacter(command: string, index: number, quote: string | null): boolean {
    const next = command.charAt(index + 1);
    return command.charAt(index) === '\\'
        && next !== ''
        && quote !== '\''
        && (quote === null || '"\\$`'.includes(next));
}

// Splits a command into the words a POSIX shell passes on, undoing
// quotePathIfNeeded: whitespace separates words, quotes group them, and a
// backslash escapes the next character. Expand home references while their
// quote/escape context is available. On Windows only double quotes group,
// a backslash is a path separator, and POSIX home references stay literal.
function splitCommandWords(command: string): string[] {
    const posix = process.platform !== 'win32';
    const words: string[] = [];
    let word: string | null = null;
    let quote: string | null = null;

    for (let index = 0; index < command.length; index++) {
        const char = command.charAt(index);
        if (quote === null && /\s/.test(char)) {
            if (word !== null) {
                words.push(word);
            }
            word = null;
        } else if (char === quote) {
            quote = null;
        } else if (quote === null && (char === '"' || (posix && char === '\''))) {
            quote = char;
            word = word ?? '';
        } else if (posix && escapesNextCharacter(command, index, quote)) {
            index++;
            word = (word ?? '') + command.charAt(index);
        } else if (posix && char === '~' && quote === null && word === null
            && (index + 1 === command.length || /[\s/]/.test(command.charAt(index + 1)))) {
            word = os.homedir();
        } else if (posix && char === '$' && quote !== '\'') {
            const homeReference = /^\$(?:HOME(?![a-zA-Z0-9_])|\{HOME\})/.exec(command.slice(index));
            if (homeReference) {
                word = (word ?? '') + os.homedir();
                index += homeReference[0].length - 1;
            } else {
                word = (word ?? '') + char;
            }
        } else {
            word = (word ?? '') + char;
        }
    }

    if (word !== null) {
        words.push(word);
    }
    return words;
}

/**
 * The ccstatusline settings file a status line command loads: the path after
 * its --config, read as the shell passes it on and resolved as ccstatusline
 * resolves it, or the default file without one. A command that runs a script
 * is taken to load the default file. Null when --config has no path, which
 * stops ccstatusline before it loads any.
 */
export function getStatusLineConfigPath(command: string): string | null {
    const words = splitCommandWords(command);
    const index = words.indexOf('--config');
    if (index === -1) {
        return resolveConfigPath();
    }

    const configPath = words[index + 1];
    return configPath && !configPath.startsWith('--')
        ? resolveConfigPath(configPath)
        : null;
}

function matchesCommandBase(command: string, baseCommand: string): boolean {
    return command === baseCommand || command.startsWith(`${baseCommand} --config `);
}

// Whether the status line runs the global `ccstatusline` from PATH (not npx, bunx or a checkout)
export function isGlobalStatusLineCommand(command: string | null | undefined): boolean {
    return matchesCommandBase(command ?? '', CCSTATUSLINE_COMMANDS.GLOBAL);
}

function isLocalDevelopmentCommand(command: string): boolean {
    return /(?:^|[\s"'\\/])ccstatusline\.ts(?=$|[\s"'])/.test(command);
}

export function classifyInstallation(
    command: string | null | undefined,
    metadata?: InstallationMetadata
): InstallationMetadata {
    const statusLineCommand = command ?? '';

    if (matchesCommandBase(statusLineCommand, CCSTATUSLINE_COMMANDS.AUTO_NPX)) {
        return {
            method: 'auto-update',
            packageManager: 'npm'
        };
    }

    if (matchesCommandBase(statusLineCommand, CCSTATUSLINE_COMMANDS.AUTO_BUNX)) {
        return {
            method: 'auto-update',
            packageManager: 'bun'
        };
    }

    if (isGlobalStatusLineCommand(statusLineCommand)) {
        if (metadata?.method === 'pinned') {
            return metadata;
        }

        return {
            method: 'self-managed',
            packageManager: 'unknown'
        };
    }

    if (isLocalDevelopmentCommand(statusLineCommand)) {
        return {
            method: 'self-managed',
            packageManager: 'unknown'
        };
    }

    return {
        method: 'unknown',
        packageManager: 'unknown'
    };
}

async function loadSavedSettingsForHookSync(): Promise<Settings | null> {
    const configPath = getConfigPath();
    if (!fs.existsSync(configPath)) {
        return null;
    }

    try {
        const content = await readFile(configPath, 'utf-8');
        const parsed = JSON.parse(content) as unknown;
        const result = SettingsSchema.safeParse(parsed);
        if (!result.success) {
            return null;
        }
        return result.data;
    } catch {
        return null;
    }
}

// A missing settings file loads as {}; any error here means the file exists
// but could not be read or parsed. Writers abort with this error rather than
// save over the file, which would discard the user's other Claude Code
// settings, or return as if their change had been made.
async function loadClaudeSettingsForUpdate(retry: string): Promise<ClaudeSettings> {
    try {
        return await loadClaudeSettings({ logErrors: false });
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`Could not read existing Claude settings at ${getClaudeSettingsPath()} (${reason}). The file was left unchanged; fix or remove it, then ${retry}.`, { cause: error });
    }
}

export async function installStatusLine({
    commandMode,
    supportsRefreshInterval = false,
    installationMetadata
}: InstallStatusLineOptions): Promise<void> {
    const settings = await loadClaudeSettingsForUpdate('install again');

    await backupClaudeSettings('.orig');

    // Update settings with our status line (confirmation already handled in TUI)
    const existingRefreshInterval = settings.statusLine?.refreshInterval;
    settings.statusLine = {
        type: 'command',
        command: buildStatusLineCommand(commandMode),
        padding: 0
    };

    // Default refreshInterval only on supported versions (>=2.1.97), but always keep an
    // existing value - the version probe also returns false when `claude --version` fails.
    const refreshInterval = supportsRefreshInterval
        ? (existingRefreshInterval ?? 10)
        : existingRefreshInterval;
    if (refreshInterval !== undefined) {
        settings.statusLine.refreshInterval = refreshInterval;
    }

    await saveClaudeSettings(settings);
    if (installationMetadata !== undefined) {
        await saveInstallationMetadata(installationMetadata);
    }

    const savedSettings = await loadSavedSettingsForHookSync();
    if (savedSettings) {
        const { syncWidgetHooks } = await import('./hooks');
        await syncWidgetHooks(savedSettings);
    }
}

export async function uninstallStatusLine(): Promise<void> {
    // Throwing here, before anything is removed, keeps the installation
    // metadata and hooks in place and stops the caller from going on to
    // remove the global package that statusLine still runs.
    const settings = await loadClaudeSettingsForUpdate('uninstall again');

    // statusLine and the managed hooks go in one write. If it fails, both
    // stay and the metadata isn't cleared, so the caller doesn't go on to
    // remove the binary they run. With neither there, the file isn't written.
    const { stripManagedHooksFromSettings } = await import('./hooks');
    const hadStatusLine = Boolean(settings.statusLine);
    delete settings.statusLine;
    const hadManagedHooks = stripManagedHooksFromSettings(settings);
    if (hadStatusLine || hadManagedHooks) {
        await saveClaudeSettings(settings);
    }

    await saveInstallationMetadata(undefined);
}

export async function getExistingStatusLine(): Promise<string | null> {
    try {
        const settings = await loadClaudeSettings({ logErrors: false });
        return settings.statusLine?.command ?? null;
    } catch {
        return null; // Can't read settings, return null
    }
}

export async function getRefreshInterval(): Promise<number | null> {
    try {
        const settings = await loadClaudeSettings({ logErrors: false });
        return settings.statusLine?.refreshInterval ?? null;
    } catch {
        return null;
    }
}

export async function setRefreshInterval(interval: number | null): Promise<void> {
    const settings = await loadClaudeSettingsForUpdate('try again');

    if (!settings.statusLine) {
        throw new Error(`No status line is configured in ${getClaudeSettingsPath()}, so there is no refresh interval to set. Install ccstatusline to Claude Code again.`);
    }

    if (interval === null) {
        delete settings.statusLine.refreshInterval;
    } else {
        settings.statusLine.refreshInterval = interval;
    }

    await saveClaudeSettings(settings);
}

const VoiceConfigSchema = z.object({ enabled: z.boolean().optional() });

const AutoCompactConfigSchema = z.object({
    autoCompactEnabled: z.boolean().optional().catch(undefined),
    autoCompactWindow: z.number().int().min(100000).max(1000000).optional().catch(undefined)
});

/** Read compaction fields independently so a layer can override just one field. */
export function getAutoCompactConfig(cwd: string = process.cwd()): { enabled?: boolean; windowSize?: number } {
    let enabled: boolean | undefined;
    let windowSize: number | undefined;
    for (const filePath of getLayeredSettingsCandidatePathsByPriority(cwd)) {
        try {
            const raw: unknown = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
            const parsed = AutoCompactConfigSchema.safeParse(raw);
            if (parsed.success) {
                enabled ??= parsed.data.autoCompactEnabled;
                windowSize ??= parsed.data.autoCompactWindow;
            }
        } catch {
            // Missing, unreadable and malformed settings contribute no overrides.
        }
        if (enabled !== undefined && windowSize !== undefined) {
            break;
        }
    }
    if (enabled === undefined) {
        try {
            // Older /config preferences live outside the layered settings files.
            const raw: unknown = JSON.parse(fs.readFileSync(getClaudeJsonPath(), 'utf-8'));
            const parsed = AutoCompactConfigSchema.safeParse(raw);
            if (parsed.success) {
                enabled = parsed.data.autoCompactEnabled;
            }
        } catch {
            // Missing, unreadable and malformed legacy preferences add no override.
        }
    }
    return { enabled, windowSize };
}

function getLayeredSettingsCandidatePathsByPriority(cwd: string): string[] {
    const userDir = getClaudeConfigDir();
    const projectDir = path.join(cwd, '.claude');
    // Highest priority first — `getVoiceConfig` returns on the first defined override.
    const candidates = [
        path.join(projectDir, 'settings.local.json'),
        path.join(projectDir, 'settings.json'),
        path.join(userDir, 'settings.local.json'),
        path.join(userDir, 'settings.json')
    ];
    return Array.from(new Set(candidates));
}

/**
 * Picks the directory whose `.claude` layer `getVoiceConfig` and `getSandboxConfig` read.
 *
 * The project directory is tried first because that is where the project settings
 * layers live; the session cwd can sit anywhere beneath it.
 */
export function resolveClaudeConfigCwd(context: RenderContext): string | undefined {
    const candidates = [
        context.data?.workspace?.project_dir,
        context.data?.cwd,
        context.data?.workspace?.current_dir
    ];

    return candidates.find(candidate => typeof candidate === 'string' && candidate.trim().length > 0);
}

interface VoiceLayerResult {
    fileExisted: boolean;
    enabled: boolean | undefined;
}

function tryReadVoiceLayer(filePath: string): VoiceLayerResult {
    let content: string;
    try {
        content = fs.readFileSync(filePath, 'utf-8');
    } catch (error) {
        // ENOENT is the common case (file just doesn't exist on this layer);
        // any other I/O error is treated the same — caller has no recovery path.
        const isMissing = (error as NodeJS.ErrnoException).code === 'ENOENT';
        return { fileExisted: !isMissing, enabled: undefined };
    }

    try {
        const parsed = JSON.parse(content) as { voice?: unknown };
        const voice = parsed.voice;
        if (voice === undefined || voice === null) {
            return { fileExisted: true, enabled: undefined };
        }
        const result = VoiceConfigSchema.safeParse(voice);
        return { fileExisted: true, enabled: result.success ? result.data.enabled : undefined };
    } catch {
        // Malformed JSON — file exists but contributes no override.
        return { fileExisted: true, enabled: undefined };
    }
}

/**
 * Reads the effective `voice.enabled` setting from Claude Code's layered configuration.
 *
 * Claude Code merges settings from up to four files, in increasing order of priority:
 *   1. <user>/settings.json
 *   2. <user>/settings.local.json
 *   3. <cwd>/.claude/settings.json
 *   4. <cwd>/.claude/settings.local.json
 *
 * The user dir respects `CLAUDE_CONFIG_DIR` (fallback `~/.claude`).
 * Lookup walks layers from highest priority to lowest and returns on the first
 * one that defines `voice.enabled` — so the typical case (one file with the field)
 * costs a single read instead of four.
 *
 * - Returns `null` if no candidate file exists (Claude Code never initialised).
 * - Returns `{ enabled: false }` if files exist but none defines `voice.enabled`
 *   (Claude Code's default — `/voice` not yet touched).
 * - Returns `{ enabled: <bool> }` reflecting the highest-priority override otherwise.
 *
 * The `voice.mode` (`hold` / `toggle`) field is not exposed; widgets only need the on/off state.
 */
export function getVoiceConfig(cwd: string = process.cwd()): { enabled: boolean } | null {
    let anyFileExisted = false;
    for (const filePath of getLayeredSettingsCandidatePathsByPriority(cwd)) {
        const layer = tryReadVoiceLayer(filePath);
        if (layer.fileExisted) {
            anyFileExisted = true;
        }
        if (layer.enabled !== undefined) {
            return { enabled: layer.enabled };
        }
    }
    return anyFileExisted ? { enabled: false } : null;
}

const SandboxConfigSchema = z.object({ enabled: z.boolean().optional() });

function tryReadSandboxLayer(filePath: string): { fileExisted: boolean; enabled: boolean | undefined } {
    let content: string;
    try {
        content = fs.readFileSync(filePath, 'utf-8');
    } catch (error) {
        // ENOENT is the common case (file just doesn't exist on this layer);
        // any other I/O error is treated the same — caller has no recovery path.
        const isMissing = (error as NodeJS.ErrnoException).code === 'ENOENT';
        return { fileExisted: !isMissing, enabled: undefined };
    }

    try {
        const parsed = JSON.parse(content) as { sandbox?: unknown };
        const sandbox = parsed.sandbox;
        if (sandbox === undefined || sandbox === null) {
            return { fileExisted: true, enabled: undefined };
        }
        const result = SandboxConfigSchema.safeParse(sandbox);
        return { fileExisted: true, enabled: result.success ? result.data.enabled : undefined };
    } catch {
        // Malformed JSON — file exists but contributes no override.
        return { fileExisted: true, enabled: undefined };
    }
}

/**
 * Reads the effective `sandbox.enabled` setting — Claude Code's bash sandbox mode —
 * from the same layered configuration as `getVoiceConfig` (project-local → project →
 * user-local → user, highest priority first; user dir respects `CLAUDE_CONFIG_DIR`).
 *
 * `/sandbox` persists its toggle to `<cwd>/.claude/settings.local.json` (the
 * highest-priority layer), so re-reading on each status refresh reflects runtime
 * toggles, not just the configured default.
 *
 * - Returns `null` if no candidate settings file exists (Claude Code never initialised).
 * - Returns `{ enabled: false }` if files exist but none defines `sandbox.enabled`
 *   (Claude Code's default — sandbox disabled).
 * - Returns `{ enabled: <bool> }` reflecting the highest-priority override otherwise.
 */
export function getSandboxConfig(cwd: string = process.cwd()): { enabled: boolean } | null {
    let anyFileExisted = false;
    for (const filePath of getLayeredSettingsCandidatePathsByPriority(cwd)) {
        const layer = tryReadSandboxLayer(filePath);
        if (layer.fileExisted) {
            anyFileExisted = true;
        }
        if (layer.enabled !== undefined) {
            return { enabled: layer.enabled };
        }
    }
    return anyFileExisted ? { enabled: false } : null;
}

const SessionManifestSchema = z.object({
    sessionId: z.string().optional(),
    name: z.string().optional().catch(undefined),
    bridgeSessionId: z.string().nullable().optional(),
    updatedAt: z.number().optional().catch(undefined)
});

type SessionManifest = z.infer<typeof SessionManifestSchema>;

/**
 * Reads the per-PID session manifests Claude Code writes to `<config>/sessions/<pid>.json`
 * and returns whether the session matching `sessionId` currently has a remote-control
 * bridge attached.
 *
 * Claude Code writes one file per running interactive session. The `bridgeSessionId`
 * field is populated when remote control (e.g. the mobile/web bridge) is connected
 * for that session. Matching by `sessionId` ensures the result reflects the *current*
 * session rather than any other concurrent Claude Code process.
 *
 * Claude Code's observed behavior on disconnect: the field is set to `null` (not removed)
 * and the file is rewritten within ~1s, so the on-disconnect transition is reflected
 * promptly at the next status-line refresh.
 *
 * - Returns `null` when the sessions directory is missing or no manifest matches —
 *   widgets should hide themselves in that case rather than render a misleading "off".
 * - Returns `{ enabled: false }` when the manifest exists but `bridgeSessionId` is
 *   missing, `null`, or empty (disconnected).
 * - Returns `{ enabled: true }` when a non-empty `bridgeSessionId` is set.
 */
export function getRemoteControlStatus(sessionId: string | undefined): { enabled: boolean } | null {
    const manifest = findSessionManifest(sessionId);
    if (manifest === null) {
        return null;
    }

    const bridge = manifest.bridgeSessionId;
    return { enabled: typeof bridge === 'string' && bridge.length > 0 };
}

function readSessionManifest(filePath: string): SessionManifest | null {
    try {
        const result = SessionManifestSchema.safeParse(JSON.parse(fs.readFileSync(filePath, 'utf-8')));
        return result.success ? result.data : null;
    } catch {
        return null;
    }
}

/**
 * Finds this session's file in `<config>/sessions/`, matched by `sessionId`. If several files
 * match, the most recently updated one wins. Returns `null` when none match.
 */
export function findSessionManifest(sessionId: string | undefined): SessionManifest | null {
    if (!sessionId) {
        return null;
    }

    const sessionsDir = path.join(getClaudeConfigDir(), 'sessions');
    let entries: string[];
    try {
        entries = fs.readdirSync(sessionsDir);
    } catch {
        return null;
    }

    let newest: SessionManifest | null = null;
    for (const entry of entries) {
        if (!entry.endsWith('.json')) {
            continue;
        }

        const manifest = readSessionManifest(path.join(sessionsDir, entry));
        if (manifest?.sessionId !== sessionId) {
            continue;
        }

        if (newest === null || (manifest.updatedAt ?? 0) > (newest.updatedAt ?? 0)) {
            newest = manifest;
        }
    }

    return newest;
}

/**
 * The name other sessions use to message one another, or `null` when the session has no
 * file or no name.
 */
export function getAgentName(sessionId: string | undefined): string | null {
    const name = findSessionManifest(sessionId)?.name;
    return name === undefined || name.length === 0 ? null : name;
}
