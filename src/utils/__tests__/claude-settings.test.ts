import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    afterAll,
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi
} from 'vitest';

import { DEFAULT_SETTINGS } from '../../types/Settings';
import {
    CCSTATUSLINE_COMMANDS,
    buildStatusLineCommand,
    classifyInstallation,
    getAgentName,
    getAutoCompactConfig,
    getClaudeCodeVersion,
    getClaudeJsonPath,
    getClaudeSettingsPath,
    getExistingStatusLine,
    getPackageCommandAvailability,
    getRefreshInterval,
    getRemoteControlStatus,
    getSandboxConfig,
    getStatusLineConfigPath,
    getVoiceConfig,
    installStatusLine,
    isClaudeCodeVersionAtLeast,
    isInstalled,
    isKnownCommand,
    loadClaudeSettings,
    loadClaudeSettingsSync,
    saveClaudeSettings,
    setRefreshInterval,
    uninstallStatusLine
} from '../claude-settings';
import * as config from '../config';

const ORIGINAL_CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR;
let testClaudeConfigDir = '';

function readInstalledCommand(): string {
    const settingsPath = getClaudeSettingsPath();
    const content = fs.readFileSync(settingsPath, 'utf-8');
    const data = JSON.parse(content) as { statusLine?: { command?: string } };
    return data.statusLine?.command ?? '';
}

function readInstalledRefreshInterval(): number | undefined {
    const settingsPath = getClaudeSettingsPath();
    const content = fs.readFileSync(settingsPath, 'utf-8');
    const data = JSON.parse(content) as { statusLine?: { refreshInterval?: number } };
    return data.statusLine?.refreshInterval;
}

function writeRawClaudeSettings(content: string): void {
    const settingsPath = getClaudeSettingsPath();
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, content, 'utf-8');
}

beforeEach(() => {
    testClaudeConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccstatusline-claude-settings-'));
    // Every home lookup in this file resolves into the temp directory: an
    // install test must never touch the developer's real configs, even when
    // a code change (or a mutation-testing mutant) breaks the settings parse
    // and the code path materialises defaults.
    vi.spyOn(os, 'homedir').mockReturnValue(testClaudeConfigDir);
    process.env.CLAUDE_CONFIG_DIR = testClaudeConfigDir;
    config.initConfigPath(path.join(testClaudeConfigDir, 'ccstatusline-settings.json'));
});

afterEach(() => {
    vi.restoreAllMocks();
    config.initConfigPath();
    // Tests may delete CLAUDE_CONFIG_DIR (the default-path resolution test);
    // restore it so later tests and other files don't reach the real home
    if (ORIGINAL_CLAUDE_CONFIG_DIR === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR;
    } else {
        process.env.CLAUDE_CONFIG_DIR = ORIGINAL_CLAUDE_CONFIG_DIR;
    }
    if (testClaudeConfigDir) {
        fs.rmSync(testClaudeConfigDir, { recursive: true, force: true });
    }
});

afterAll(() => {
    if (ORIGINAL_CLAUDE_CONFIG_DIR === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR;
    } else {
        process.env.CLAUDE_CONFIG_DIR = ORIGINAL_CLAUDE_CONFIG_DIR;
    }
});

describe('getAutoCompactConfig', () => {
    function writeLayer(relativePath: string, value: unknown): void {
        const file = path.join(testClaudeConfigDir, relativePath);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(value));
    }

    it('reads token counts from the overridden Claude config directory', () => {
        writeLayer('settings.json', { autoCompactWindow: 200000, autoCompactEnabled: false });
        expect(getAutoCompactConfig(path.join(testClaudeConfigDir, 'project'))).toEqual({ enabled: false, windowSize: 200000 });
    });

    it.each([true, false])('falls back to the legacy toggle %s without taking its window', (enabled) => {
        writeLayer('.claude.json', { autoCompactEnabled: enabled, autoCompactWindow: 100000 });
        writeLayer('settings.json', { autoCompactWindow: 300000 });
        expect(getAutoCompactConfig(path.join(testClaudeConfigDir, 'project'))).toEqual({ enabled, windowSize: 300000 });
    });

    it('reads the legacy preference from the home directory without a config override', () => {
        delete process.env.CLAUDE_CONFIG_DIR;
        writeLayer('.claude.json', { autoCompactEnabled: false });
        expect(getAutoCompactConfig(path.join(testClaudeConfigDir, 'project')).enabled).toBe(false);
    });

    it.each([true, false])('prioritizes an explicit settings toggle %s over the legacy preference', (enabled) => {
        writeLayer('.claude.json', { autoCompactEnabled: !enabled });
        writeLayer('settings.json', { autoCompactEnabled: enabled });
        expect(getAutoCompactConfig(path.join(testClaudeConfigDir, 'project')).enabled).toBe(enabled);
    });

    it.each(['{ invalid JSON', 'null', '{"autoCompactEnabled":"false"}', '{}'])('ignores invalid legacy preferences: %s', (content) => {
        fs.writeFileSync(getClaudeJsonPath(), content);
        expect(getAutoCompactConfig(path.join(testClaudeConfigDir, 'project'))).toEqual({ enabled: undefined, windowSize: undefined });
    });

    it('merges each field independently with local settings above project and user settings', () => {
        writeLayer('settings.json', { autoCompactWindow: 800000, autoCompactEnabled: false });
        writeLayer('settings.local.json', { autoCompactWindow: 600000 });
        writeLayer('project/.claude/settings.json', { autoCompactWindow: 400000, autoCompactEnabled: true });
        writeLayer('project/.claude/settings.local.json', { autoCompactWindow: 200000 });
        expect(getAutoCompactConfig(path.join(testClaudeConfigDir, 'project'))).toEqual({ enabled: true, windowSize: 200000 });
    });

    it('ignores malformed fields individually and never rewrites malformed JSON', () => {
        writeLayer('settings.json', { autoCompactWindow: 500000, autoCompactEnabled: true });
        writeLayer('project/.claude/settings.json', { autoCompactWindow: '60', autoCompactEnabled: false });
        const localFile = path.join(testClaudeConfigDir, 'project/.claude/settings.local.json');
        fs.writeFileSync(localFile, '{ invalid JSON');
        expect(getAutoCompactConfig(path.join(testClaudeConfigDir, 'project'))).toEqual({ enabled: false, windowSize: 500000 });
        expect(fs.readFileSync(localFile, 'utf-8')).toBe('{ invalid JSON');
    });

    it.each([80, 0, -1, 1000001, 200000.5, null, '200000'])('ignores an invalid window of %s', (window) => {
        writeLayer('settings.json', { autoCompactWindow: window });
        expect(getAutoCompactConfig(path.join(testClaudeConfigDir, 'project')).windowSize).toBeUndefined();
    });

    it('refreshes settings and does not leak values between projects', () => {
        writeLayer('project/.claude/settings.json', { autoCompactWindow: 200000 });
        expect(getAutoCompactConfig(path.join(testClaudeConfigDir, 'project')).windowSize).toBe(200000);
        writeLayer('project/.claude/settings.json', { autoCompactWindow: 300000 });
        expect(getAutoCompactConfig(path.join(testClaudeConfigDir, 'project')).windowSize).toBe(300000);
        expect(getAutoCompactConfig(path.join(testClaudeConfigDir, 'other')).windowSize).toBeUndefined();
    });
});

describe('isKnownCommand', () => {
    it('should match exact NPM command', () => {
        expect(isKnownCommand(CCSTATUSLINE_COMMANDS.NPM)).toBe(true);
    });

    it('should match exact BUNX command', () => {
        expect(isKnownCommand(CCSTATUSLINE_COMMANDS.BUNX)).toBe(true);
    });

    it('should match exact SELF_MANAGED command', () => {
        expect(isKnownCommand(CCSTATUSLINE_COMMANDS.SELF_MANAGED)).toBe(true);
    });

    it('should match NPM command with --config and simple path', () => {
        expect(isKnownCommand(`${CCSTATUSLINE_COMMANDS.NPM} --config /tmp/settings.json`)).toBe(true);
    });

    it('should match BUNX command with --config and quoted path with spaces', () => {
        expect(isKnownCommand(`${CCSTATUSLINE_COMMANDS.BUNX} --config '/my path/settings.json'`)).toBe(true);
    });

    it('should match command with --config and quoted path with parens', () => {
        expect(isKnownCommand(`${CCSTATUSLINE_COMMANDS.NPM} --config '/my(path)/settings.json'`)).toBe(true);
    });

    it('should match command with --config and double-quoted Windows path', () => {
        expect(isKnownCommand(`${CCSTATUSLINE_COMMANDS.NPM} --config "C:\\Users\\Alice\\My Settings\\settings.json"`)).toBe(true);
    });

    it('should not match unknown commands', () => {
        expect(isKnownCommand('some-other-command')).toBe(false);
    });

    it('should not match empty string', () => {
        expect(isKnownCommand('')).toBe(false);
    });

    it('should not match partial prefix', () => {
        expect(isKnownCommand('npx -y ccstatusline')).toBe(false);
    });

    it('should not match prefix that is a substring', () => {
        expect(isKnownCommand('npx -y ccstatusline@latestFOO')).toBe(false);
    });

    it('should match command containing ccstatusline.ts', () => {
        expect(isKnownCommand('bun run /home/user/ccstatusline/src/ccstatusline.ts')).toBe(true);
    });

    it('should match command containing a quoted ccstatusline.ts path', () => {
        expect(isKnownCommand('bun run "/Users/Jane Doe/ccstatusline/src/ccstatusline.ts"')).toBe(true);
    });

    it('should match global command with --config', () => {
        expect(isKnownCommand(`${CCSTATUSLINE_COMMANDS.GLOBAL} --config /tmp/settings.json`)).toBe(true);
    });
});

describe('classifyInstallation', () => {
    it('classifies existing npx latest commands as auto-update npm', () => {
        expect(classifyInstallation(CCSTATUSLINE_COMMANDS.NPM)).toEqual({
            method: 'auto-update',
            packageManager: 'npm'
        });
    });

    it('classifies existing bunx latest commands as auto-update bun', () => {
        expect(classifyInstallation(CCSTATUSLINE_COMMANDS.BUNX)).toEqual({
            method: 'auto-update',
            packageManager: 'bun'
        });
    });

    it('classifies global commands without metadata as self-managed unknown', () => {
        expect(classifyInstallation(CCSTATUSLINE_COMMANDS.GLOBAL)).toEqual({
            method: 'self-managed',
            packageManager: 'unknown'
        });
    });

    it('uses pinned metadata for global commands', () => {
        expect(classifyInstallation(CCSTATUSLINE_COMMANDS.GLOBAL, {
            method: 'pinned',
            installedVersion: '2.2.13'
        })).toEqual({
            method: 'pinned',
            installedVersion: '2.2.13'
        });
    });

    it('classifies local development commands as self-managed unknown', () => {
        expect(classifyInstallation('bun run /repo/src/ccstatusline.ts')).toEqual({
            method: 'self-managed',
            packageManager: 'unknown'
        });
    });
});

describe('Claude config paths', () => {
    it('should resolve .claude.json inside CLAUDE_CONFIG_DIR when configured', () => {
        expect(getClaudeJsonPath()).toBe(path.join(testClaudeConfigDir, '.claude.json'));
    });

    it('should resolve .claude.json beside the default Claude config dir when CLAUDE_CONFIG_DIR is unset', () => {
        delete process.env.CLAUDE_CONFIG_DIR;

        expect(getClaudeJsonPath()).toBe(path.join(os.homedir(), '.claude.json'));
    });

    it('should use default .claude.json path when CLAUDE_CONFIG_DIR points to a file', () => {
        const invalidConfigDir = path.join(testClaudeConfigDir, 'not-a-dir');
        fs.writeFileSync(invalidConfigDir, 'not a directory', 'utf-8');
        process.env.CLAUDE_CONFIG_DIR = invalidConfigDir;

        expect(getClaudeJsonPath()).toBe(path.join(os.homedir(), '.claude.json'));
    });
});

describe('buildCommand via installStatusLine', () => {
    it('should use base command when no custom config path', async () => {
        config.initConfigPath();
        await installStatusLine({ commandMode: 'auto-npx' });
        expect(readInstalledCommand()).toBe(CCSTATUSLINE_COMMANDS.NPM);
    });

    it('should append --config with simple path (no quoting needed)', async () => {
        vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
        vi.spyOn(config, 'getConfigPath').mockReturnValue('/tmp/settings.json');
        await installStatusLine({ commandMode: 'auto-npx' });
        expect(readInstalledCommand()).toBe(`${CCSTATUSLINE_COMMANDS.NPM} --config /tmp/settings.json`);
    });

    it('should quote path with spaces', async () => {
        vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
        vi.spyOn(config, 'getConfigPath').mockReturnValue('/my path/settings.json');
        await installStatusLine({ commandMode: 'auto-npx' });
        expect(readInstalledCommand()).toBe(`${CCSTATUSLINE_COMMANDS.NPM} --config '/my path/settings.json'`);
    });

    it('should quote path with parentheses', async () => {
        vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
        vi.spyOn(config, 'getConfigPath').mockReturnValue('/my(path)/settings.json');
        await installStatusLine({ commandMode: 'auto-npx' });
        expect(readInstalledCommand()).toBe(`${CCSTATUSLINE_COMMANDS.NPM} --config '/my(path)/settings.json'`);
    });

    it('should escape embedded single quotes in path', async () => {
        vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
        vi.spyOn(config, 'getConfigPath').mockReturnValue('/my\'path/settings.json');
        await installStatusLine({ commandMode: 'auto-npx' });
        expect(readInstalledCommand()).toBe(`${CCSTATUSLINE_COMMANDS.NPM} --config '/my'\\''path/settings.json'`);
    });

    it('should use bunx command when commandMode is auto-bunx', async () => {
        vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
        vi.spyOn(config, 'getConfigPath').mockReturnValue('/my path/settings.json');
        await installStatusLine({ commandMode: 'auto-bunx' });
        expect(readInstalledCommand()).toBe(`${CCSTATUSLINE_COMMANDS.BUNX} --config '/my path/settings.json'`);
    });

    it('should generate global command with custom config path', () => {
        vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
        vi.spyOn(config, 'getConfigPath').mockReturnValue('/my path/settings.json');
        expect(buildStatusLineCommand('global')).toBe(`${CCSTATUSLINE_COMMANDS.GLOBAL} --config '/my path/settings.json'`);
    });

    it('should install global command for pinned installs and save metadata', async () => {
        const configPath = path.join(testClaudeConfigDir, 'pinned-settings.json');
        config.initConfigPath(configPath);

        await installStatusLine({
            commandMode: 'global',
            installationMetadata: {
                method: 'pinned',
                installedVersion: '2.2.13'
            }
        });

        expect(readInstalledCommand()).toBe(`${CCSTATUSLINE_COMMANDS.GLOBAL} --config ${configPath}`);
        const savedSettings = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as { installation?: unknown };
        expect(savedSettings.installation).toEqual({
            method: 'pinned',
            installedVersion: '2.2.13'
        });
    });

    it('should sync hooks on install when settings include hook-enabled widgets', async () => {
        const configPath = path.join(testClaudeConfigDir, 'ccstatusline-settings.json');
        config.initConfigPath(configPath);
        const settingsWithSkills = {
            ...DEFAULT_SETTINGS,
            lines: [[{ id: 'skills-1', type: 'skills' }], [], []]
        };
        fs.writeFileSync(configPath, JSON.stringify(settingsWithSkills, null, 2), 'utf-8');

        await installStatusLine({ commandMode: 'auto-npx' });

        const installedCommand = `${CCSTATUSLINE_COMMANDS.NPM} --config ${configPath}`;
        const claudeSettings = await loadClaudeSettings();
        expect(claudeSettings.statusLine?.command).toBe(installedCommand);
        const hooks = (claudeSettings.hooks ?? {}) as Record<string, unknown[]>;
        expect(hooks.PreToolUse).toEqual([
            {
                _tag: 'ccstatusline-managed',
                matcher: 'Skill',
                hooks: [{ type: 'command', command: `${installedCommand} --hook` }]
            }
        ]);
        expect(hooks.UserPromptSubmit).toEqual([
            {
                _tag: 'ccstatusline-managed',
                hooks: [{ type: 'command', command: `${installedCommand} --hook` }]
            }
        ]);
    });

    it('installs hooks for a config path containing a literal $HOME', async () => {
        const configPath = path.join(testClaudeConfigDir, '$HOME', 'settings.json');
        config.initConfigPath(configPath);
        fs.mkdirSync(path.dirname(configPath));
        fs.writeFileSync(configPath, JSON.stringify({
            ...DEFAULT_SETTINGS,
            lines: [[{ id: 'skills-1', type: 'skills' }]]
        }));

        await installStatusLine({ commandMode: 'global' });

        const claudeSettings = await loadClaudeSettings();
        const hooks = (claudeSettings.hooks ?? {}) as Record<string, unknown[]>;
        expect(hooks.PreToolUse).toHaveLength(1);
        expect(hooks.UserPromptSubmit).toHaveLength(1);
    });

    it('should sync hooks from the final global statusline command', async () => {
        const configPath = path.join(testClaudeConfigDir, 'global-settings.json');
        config.initConfigPath(configPath);
        fs.writeFileSync(configPath, JSON.stringify({
            ...DEFAULT_SETTINGS,
            lines: [[{ id: 'skills-1', type: 'skills' }], [], []]
        }, null, 2), 'utf-8');

        await installStatusLine({
            commandMode: 'global',
            installationMetadata: {
                method: 'pinned',
                installedVersion: '2.2.13'
            }
        });

        const installedCommand = `${CCSTATUSLINE_COMMANDS.GLOBAL} --config ${configPath}`;
        const claudeSettings = await loadClaudeSettings();
        expect(claudeSettings.statusLine?.command).toBe(installedCommand);
        const hooks = (claudeSettings.hooks ?? {}) as Record<string, unknown[]>;
        expect(hooks.PreToolUse).toEqual([
            {
                _tag: 'ccstatusline-managed',
                matcher: 'Skill',
                hooks: [{ type: 'command', command: `${installedCommand} --hook` }]
            }
        ]);
    });
});

describe('getStatusLineConfigPath', () => {
    it('reads the config a command loads as the shell passes its --config path on', () => {
        vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
        config.initConfigPath();
        const defaultPath = config.getConfigPath();
        const home = os.homedir();

        expect(getStatusLineConfigPath(CCSTATUSLINE_COMMANDS.NPM)).toBe(defaultPath);
        expect(getStatusLineConfigPath('~/.claude/ccstatusline-wrapper.sh')).toBe(defaultPath);
        expect(getStatusLineConfigPath('ccstatusline --config ~/a.json')).toBe(path.join(home, 'a.json'));
        expect(getStatusLineConfigPath('ccstatusline --config "$HOME/my configs/a.json" --hook')).toBe(path.join(home, 'my configs', 'a.json'));
        expect(getStatusLineConfigPath('ccstatusline --config my\\ configs/a.json')).toBe(path.resolve('my configs/a.json'));
        expect(getStatusLineConfigPath('ccstatusline --config')).toBeNull();
        expect(getStatusLineConfigPath('ccstatusline --config --hook')).toBeNull();
    });

    it('reads back the config path of every command buildStatusLineCommand writes', () => {
        vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
        const getConfigPath = vi.spyOn(config, 'getConfigPath');

        for (const configPath of ['/tmp/settings.json', '/my path/settings.json', '/my\'path/settings.json', '/a "b" $c `d` \\e/settings.json', '/tmp/$HOME/settings.json', '/tmp/${HOME}/settings.json']) {
            getConfigPath.mockReturnValue(configPath);
            expect(getStatusLineConfigPath(buildStatusLineCommand('auto-npx'))).toBe(configPath);
        }
    });

    it.each([
        ['\'~/a.json\'', '~/a.json'],
        ['"~/a.json"', '~/a.json'],
        ['\\~/a.json', '~/a.json'],
        ['\'$HOME/a.json\'', '$HOME/a.json'],
        ['\'${HOME}/a.json\'', '${HOME}/a.json'],
        ['\\$HOME/a.json', '$HOME/a.json'],
        ['"\\$HOME/a.json"', '$HOME/a.json'],
        ['"\\${HOME}/a.json"', '${HOME}/a.json'],
        ['""~/a.json', '~/a.json'],
        ['$HOME_suffix/a.json', '$HOME_suffix/a.json'],
        ['$HOME2/a.json', '$HOME2/a.json']
    ])('keeps literal home references in %s', (argument, expected) => {
        vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
        expect(getStatusLineConfigPath(`ccstatusline --config ${argument}`)).toBe(path.resolve(expected));
    });

    it.each(['$HOME', '${HOME}', '"$HOME"', '"${HOME}"', '~'])('expands unescaped %s with mixed quoting', (homeReference) => {
        vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
        expect(getStatusLineConfigPath(`ccstatusline --config ${homeReference}/'my configs/$HOME'/a.json`))
            .toBe(path.join(os.homedir(), 'my configs', '$HOME', 'a.json'));
    });

    it('keeps the backslashes of a Windows path', () => {
        vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');

        expect(getStatusLineConfigPath('ccstatusline --config "C:\\Users\\me\\my configs\\a.json"')).toBe(path.resolve('C:\\Users\\me\\my configs\\a.json'));
        expect(getStatusLineConfigPath('ccstatusline --config "C:\\$HOME\\a.json"')).toBe(path.resolve('C:\\$HOME\\a.json'));
    });
});

describe('installStatusLine refreshInterval', () => {
    it('should set refreshInterval to 10 when version is supported', async () => {
        config.initConfigPath();
        await installStatusLine({ commandMode: 'auto-npx', supportsRefreshInterval: true });
        expect(readInstalledRefreshInterval()).toBe(10);
    });

    it('should not set refreshInterval when version is unsupported', async () => {
        config.initConfigPath();
        await installStatusLine({ commandMode: 'auto-npx', supportsRefreshInterval: false });
        expect(readInstalledRefreshInterval()).toBeUndefined();
    });

    it('should preserve existing refreshInterval on re-install', async () => {
        writeRawClaudeSettings(JSON.stringify({
            statusLine: {
                type: 'command',
                command: CCSTATUSLINE_COMMANDS.NPM,
                padding: 0,
                refreshInterval: 5
            }
        }));
        await installStatusLine({ commandMode: 'auto-npx', supportsRefreshInterval: true });
        expect(readInstalledRefreshInterval()).toBe(5);
    });

    it('should preserve existing refreshInterval when version is unsupported', async () => {
        writeRawClaudeSettings(JSON.stringify({
            statusLine: {
                type: 'command',
                command: CCSTATUSLINE_COMMANDS.NPM,
                padding: 0,
                refreshInterval: 5
            }
        }));
        await installStatusLine({ commandMode: 'auto-npx', supportsRefreshInterval: false });
        expect(readInstalledRefreshInterval()).toBe(5);
    });
});

describe('refreshInterval', () => {
    it('getRefreshInterval should return null when no settings exist', async () => {
        await expect(getRefreshInterval()).resolves.toBeNull();
    });

    it('getRefreshInterval should return null when statusLine has no refreshInterval', async () => {
        await saveClaudeSettings({
            statusLine: {
                type: 'command',
                command: CCSTATUSLINE_COMMANDS.NPM,
                padding: 0
            }
        });
        await expect(getRefreshInterval()).resolves.toBeNull();
    });

    it('getRefreshInterval should return the configured value', async () => {
        await saveClaudeSettings({
            statusLine: {
                type: 'command',
                command: CCSTATUSLINE_COMMANDS.NPM,
                padding: 0,
                refreshInterval: 5
            }
        });
        await expect(getRefreshInterval()).resolves.toBe(5);
    });

    it('setRefreshInterval should set the value on existing statusLine', async () => {
        await saveClaudeSettings({
            statusLine: {
                type: 'command',
                command: CCSTATUSLINE_COMMANDS.NPM,
                padding: 0
            }
        });

        await setRefreshInterval(15);

        const settings = await loadClaudeSettings();
        expect(settings.statusLine?.refreshInterval).toBe(15);
    });

    it('setRefreshInterval with null should remove refreshInterval', async () => {
        await saveClaudeSettings({
            statusLine: {
                type: 'command',
                command: CCSTATUSLINE_COMMANDS.NPM,
                padding: 0,
                refreshInterval: 10
            }
        });

        await setRefreshInterval(null);

        const settings = await loadClaudeSettings();
        expect(settings.statusLine?.refreshInterval).toBeUndefined();
    });

    it('setRefreshInterval should reject without writing when no statusLine exists', async () => {
        await saveClaudeSettings({});

        await expect(setRefreshInterval(10)).rejects.toThrow(getClaudeSettingsPath());

        const settings = await loadClaudeSettings();
        expect(settings.statusLine).toBeUndefined();
    });

    it('getRefreshInterval should return null without logging when settings cannot be loaded', async () => {
        writeRawClaudeSettings('{ invalid json');
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

        await expect(getRefreshInterval()).resolves.toBeNull();
        expect(consoleErrorSpy).not.toHaveBeenCalled();
    });

    it('setRefreshInterval should reject and leave unreadable settings untouched', async () => {
        writeRawClaudeSettings('{ invalid json');
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const settingsPath = getClaudeSettingsPath();

        await expect(setRefreshInterval(10)).rejects.toThrow(settingsPath);

        expect(fs.readFileSync(settingsPath, 'utf-8')).toBe('{ invalid json');
        expect(fs.existsSync(`${settingsPath}.bak`)).toBe(false);
        expect(consoleErrorSpy).not.toHaveBeenCalled();
    });
});

describe('backup and error handling behavior', () => {
    it('saveClaudeSettings should create .bak backup before overwrite', async () => {
        writeRawClaudeSettings(JSON.stringify({
            statusLine: {
                type: 'command',
                command: 'preexisting-command',
                padding: 1
            }
        }));

        await saveClaudeSettings({
            statusLine: {
                type: 'command',
                command: CCSTATUSLINE_COMMANDS.NPM,
                padding: 0
            }
        });

        const settingsPath = getClaudeSettingsPath();
        const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as { statusLine?: { command?: string } };
        expect(saved.statusLine?.command).toBe(CCSTATUSLINE_COMMANDS.NPM);
        expect(fs.existsSync(`${settingsPath}.bak`)).toBe(true);

        const backup = JSON.parse(fs.readFileSync(`${settingsPath}.bak`, 'utf-8')) as { statusLine?: { command?: string } };
        expect(backup.statusLine?.command).toBe('preexisting-command');
    });

    it('installStatusLine should create .orig backup before updating settings', async () => {
        writeRawClaudeSettings(JSON.stringify({
            statusLine: {
                type: 'command',
                command: 'old-command',
                padding: 1
            }
        }));

        await installStatusLine({ commandMode: 'auto-npx' });

        const settingsPath = getClaudeSettingsPath();
        expect(fs.existsSync(`${settingsPath}.orig`)).toBe(true);

        const orig = JSON.parse(fs.readFileSync(`${settingsPath}.orig`, 'utf-8')) as { statusLine?: { command?: string } };
        expect(orig.statusLine?.command).toBe('old-command');
    });

    // settings.json can hold secrets (env, apiKeyHelper), so its backups must
    // not be readable by anyone who can't read it
    it.skipIf(process.platform === 'win32')('gives .bak and .orig backups the permissions of a private settings file', async () => {
        writeRawClaudeSettings(JSON.stringify({ effortLevel: 'high' }));
        const settingsPath = getClaudeSettingsPath();
        fs.chmodSync(settingsPath, 0o600);
        // A backup left from before keeps its own permissions when overwritten
        fs.writeFileSync(`${settingsPath}.bak`, '{}', 'utf-8');
        fs.chmodSync(`${settingsPath}.bak`, 0o644);

        await installStatusLine({ commandMode: 'auto-npx' });

        expect(fs.statSync(settingsPath).mode & 0o777).toBe(0o600);
        expect(fs.statSync(`${settingsPath}.orig`).mode & 0o777).toBe(0o600);
        expect(fs.statSync(`${settingsPath}.bak`).mode & 0o777).toBe(0o600);
    });

    it('loadClaudeSettings should return empty object when settings file is missing', async () => {
        await expect(loadClaudeSettings()).resolves.toEqual({});
    });

    it('loadClaudeSettings should log and throw when settings file is invalid JSON', async () => {
        writeRawClaudeSettings('{ invalid json');
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            await expect(loadClaudeSettings()).rejects.toThrow();
            expect(consoleErrorSpy).toHaveBeenCalledWith(
                'Failed to load Claude settings:',
                expect.anything()
            );
        } finally {
            consoleErrorSpy.mockRestore();
        }
    });

    it('isInstalled should return false when settings cannot be loaded', async () => {
        writeRawClaudeSettings('{ invalid json');
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            await expect(isInstalled()).resolves.toBe(false);
            expect(consoleErrorSpy).not.toHaveBeenCalled();
        } finally {
            consoleErrorSpy.mockRestore();
        }
    });

    it('installStatusLine should abort without touching existing settings that cannot be parsed', async () => {
        writeRawClaudeSettings('{ invalid json');
        const settingsPath = getClaudeSettingsPath();

        const installPromise = installStatusLine({ commandMode: 'auto-npx' });
        await expect(installPromise).rejects.toThrow(settingsPath);

        expect(fs.readFileSync(settingsPath, 'utf-8')).toBe('{ invalid json');
        expect(fs.existsSync(`${settingsPath}.bak`)).toBe(false);
        expect(fs.existsSync(`${settingsPath}.orig`)).toBe(false);
    });

    it('uninstallStatusLine should abort without touching settings that cannot be parsed', async () => {
        writeRawClaudeSettings('{ invalid json');
        const settingsPath = getClaudeSettingsPath();
        const installation = { method: 'pinned', installedVersion: '2.2.13' };
        fs.writeFileSync(config.getConfigPath(), JSON.stringify({ ...DEFAULT_SETTINGS, installation }), 'utf-8');
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

        await expect(uninstallStatusLine()).rejects.toThrow(settingsPath);

        expect(fs.readFileSync(settingsPath, 'utf-8')).toBe('{ invalid json');
        expect(fs.existsSync(`${settingsPath}.bak`)).toBe(false);
        const savedSettings = JSON.parse(fs.readFileSync(config.getConfigPath(), 'utf-8')) as { installation?: unknown };
        expect(savedSettings.installation).toEqual(installation);
        expect(consoleErrorSpy).not.toHaveBeenCalled();
    });

    it('uninstallStatusLine should remove all managed hooks', async () => {
        writeRawClaudeSettings(JSON.stringify({
            statusLine: {
                type: 'command',
                command: CCSTATUSLINE_COMMANDS.NPM,
                padding: 0
            },
            hooks: {
                PreToolUse: [
                    {
                        _tag: 'ccstatusline-managed',
                        matcher: 'Skill',
                        hooks: [{ type: 'command', command: `${CCSTATUSLINE_COMMANDS.NPM} --hook` }]
                    },
                    {
                        matcher: 'Other',
                        hooks: [{ type: 'command', command: 'keep-me' }]
                    }
                ],
                UserPromptSubmit: [
                    {
                        _tag: 'ccstatusline-managed',
                        hooks: [{ type: 'command', command: `${CCSTATUSLINE_COMMANDS.NPM} --hook` }]
                    }
                ]
            }
        }));

        await uninstallStatusLine();

        const settingsPath = getClaudeSettingsPath();
        const updated = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as {
            statusLine?: unknown;
            hooks?: Record<string, unknown[]>;
        };
        expect(updated.statusLine).toBeUndefined();
        expect(updated.hooks).toEqual({
            PreToolUse: [
                {
                    matcher: 'Other',
                    hooks: [{ type: 'command', command: 'keep-me' }]
                }
            ]
        });
    });

    it('uninstallStatusLine should abort when managed hooks are left in settings that cannot be written', async () => {
        const content = JSON.stringify({
            hooks: {
                UserPromptSubmit: [
                    {
                        _tag: 'ccstatusline-managed',
                        hooks: [{ type: 'command', command: `${CCSTATUSLINE_COMMANDS.NPM} --hook` }]
                    }
                ]
            }
        });
        writeRawClaudeSettings(content);
        const settingsPath = getClaudeSettingsPath();
        fs.chmodSync(settingsPath, 0o444);
        const installation = { method: 'pinned', installedVersion: '2.2.13' };
        fs.writeFileSync(config.getConfigPath(), JSON.stringify({ ...DEFAULT_SETTINGS, installation }), 'utf-8');

        await expect(uninstallStatusLine()).rejects.toMatchObject({ code: 'EACCES' });

        expect(fs.readFileSync(settingsPath, 'utf-8')).toBe(content);
        const savedSettings = JSON.parse(fs.readFileSync(config.getConfigPath(), 'utf-8')) as { installation?: unknown };
        expect(savedSettings.installation).toEqual(installation);
    });

    it('uninstallStatusLine should leave settings without the status line or managed hooks unwritten', async () => {
        const content = JSON.stringify({
            effortLevel: 'high',
            hooks: {
                PreToolUse: [
                    {
                        matcher: 'Other',
                        hooks: [{ type: 'command', command: 'keep-me' }]
                    }
                ]
            }
        });
        writeRawClaudeSettings(content);
        const settingsPath = getClaudeSettingsPath();
        fs.chmodSync(settingsPath, 0o444);
        const installation = { method: 'pinned', installedVersion: '2.2.13' };
        fs.writeFileSync(config.getConfigPath(), JSON.stringify({ ...DEFAULT_SETTINGS, installation }), 'utf-8');

        await uninstallStatusLine();

        expect(fs.readFileSync(settingsPath, 'utf-8')).toBe(content);
        expect(fs.existsSync(`${settingsPath}.bak`)).toBe(false);
        const savedSettings = JSON.parse(fs.readFileSync(config.getConfigPath(), 'utf-8')) as { installation?: unknown };
        expect(savedSettings.installation).toBeUndefined();
    });

    it('uninstallStatusLine should keep hook entries it does not recognize', async () => {
        const otherHooks = {
            Stop: { type: 'command', command: 'not-a-list' },
            PreToolUse: [
                null,
                'not-an-entry',
                { matcher: 'Other', hooks: 'not-a-list' },
                { matcher: 'Mixed', hooks: [null, { type: 'command', command: 'keep-me' }] }
            ]
        };
        writeRawClaudeSettings(JSON.stringify({
            statusLine: {
                type: 'command',
                command: CCSTATUSLINE_COMMANDS.NPM,
                padding: 0
            },
            hooks: {
                ...otherHooks,
                PreToolUse: [
                    ...otherHooks.PreToolUse,
                    {
                        _tag: 'ccstatusline-managed',
                        hooks: [{ type: 'command', command: `${CCSTATUSLINE_COMMANDS.NPM} --hook` }]
                    }
                ]
            }
        }));

        await uninstallStatusLine();

        const updated = JSON.parse(fs.readFileSync(getClaudeSettingsPath(), 'utf-8')) as {
            statusLine?: unknown;
            hooks?: unknown;
        };
        expect(updated.statusLine).toBeUndefined();
        expect(updated.hooks).toEqual(otherHooks);
    });

    it('uninstallStatusLine should back up the settings as they were before the uninstall', async () => {
        const content = JSON.stringify({
            statusLine: {
                type: 'command',
                command: CCSTATUSLINE_COMMANDS.NPM,
                padding: 0
            },
            hooks: {
                UserPromptSubmit: [
                    {
                        _tag: 'ccstatusline-managed',
                        hooks: [{ type: 'command', command: `${CCSTATUSLINE_COMMANDS.NPM} --hook` }]
                    }
                ]
            }
        });
        writeRawClaudeSettings(content);

        await uninstallStatusLine();

        const settingsPath = getClaudeSettingsPath();
        expect(JSON.parse(fs.readFileSync(settingsPath, 'utf-8'))).toEqual({});
        expect(fs.readFileSync(`${settingsPath}.bak`, 'utf-8')).toBe(content);
    });

    it('getExistingStatusLine should return null when settings cannot be loaded', async () => {
        writeRawClaudeSettings('{ invalid json');
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            await expect(getExistingStatusLine()).resolves.toBeNull();
            expect(consoleErrorSpy).not.toHaveBeenCalled();
        } finally {
            consoleErrorSpy.mockRestore();
        }
    });

    it('isInstalled should accept known commands with --config and undefined padding', async () => {
        await saveClaudeSettings({
            statusLine: {
                type: 'command',
                command: `${CCSTATUSLINE_COMMANDS.NPM} --config /tmp/settings.json`
            }
        });

        await expect(isInstalled()).resolves.toBe(true);
    });

    it('isInstalled should accept quoted local development commands when padding is undefined', async () => {
        await saveClaudeSettings({
            statusLine: {
                type: 'command',
                command: 'bun run "/Users/Jane Doe/ccstatusline/src/ccstatusline.ts"'
            }
        });

        await expect(isInstalled()).resolves.toBe(true);
    });

    it('installStatusLine should log and still install when the .orig backup cannot be written', async () => {
        writeRawClaudeSettings(JSON.stringify({ effortLevel: 'high' }));
        const settingsPath = getClaudeSettingsPath();
        // A directory where the backup file should go makes the backup write fail.
        fs.mkdirSync(`${settingsPath}.orig`);
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

        await installStatusLine({ commandMode: 'auto-npx' });

        const installed = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as { effortLevel?: string; statusLine?: { command?: string } };
        expect(installed.statusLine?.command).toBe(buildStatusLineCommand('auto-npx'));
        expect(installed.effortLevel).toBe('high');
        expect(consoleErrorSpy).toHaveBeenCalledWith('Failed to backup Claude settings:', expect.anything());
    });

    it.each([
        {
            name: 'fails validation',
            content: JSON.stringify({ colorLevel: 'not-a-level', lines: [[{ id: 'skills-1', type: 'skills' }]] })
        },
        {
            name: 'is not valid JSON',
            content: '{ "lines": [[{ "id": "skills-1", "type": "skills" }]]'
        }
    ])('installStatusLine should install without syncing hooks when the ccstatusline config $name', async ({ content }) => {
        fs.writeFileSync(config.getConfigPath(), content, 'utf-8');

        await installStatusLine({ commandMode: 'auto-npx' });

        const claudeSettings = await loadClaudeSettings();
        expect(claudeSettings.statusLine?.command).toBe(buildStatusLineCommand('auto-npx'));
        expect(claudeSettings.hooks).toBeUndefined();
    });
});

describe('loadClaudeSettingsSync', () => {
    it('should return an empty object when the settings file is missing', () => {
        expect(loadClaudeSettingsSync()).toEqual({});
    });

    it('should parse the settings file', () => {
        writeRawClaudeSettings(JSON.stringify({ statusLine: { type: 'command', command: 'my-command', padding: 0 } }));

        expect(loadClaudeSettingsSync()).toEqual({ statusLine: { type: 'command', command: 'my-command', padding: 0 } });
    });

    it('should log and throw when the settings file is invalid JSON', () => {
        writeRawClaudeSettings('{ invalid json');
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

        expect(() => loadClaudeSettingsSync()).toThrow(SyntaxError);
        expect(consoleErrorSpy).toHaveBeenCalledWith('Failed to load Claude settings:', expect.anything());
    });

    it('should throw without logging when logErrors is false', () => {
        writeRawClaudeSettings('{ invalid json');
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

        expect(() => loadClaudeSettingsSync({ logErrors: false })).toThrow(SyntaxError);
        expect(consoleErrorSpy).not.toHaveBeenCalled();
    });
});

describe('getClaudeCodeVersion', () => {
    it('should parse version from claude --version output', () => {
        vi.spyOn(childProcess, 'execSync').mockReturnValue('2.1.97 (Claude Code)\n');
        expect(getClaudeCodeVersion()).toBe('2.1.97');
    });

    it('should parse version without suffix text', () => {
        vi.spyOn(childProcess, 'execSync').mockReturnValue('3.0.0\n');
        expect(getClaudeCodeVersion()).toBe('3.0.0');
    });

    it('should return null when claude is not installed', () => {
        vi.spyOn(childProcess, 'execSync').mockImplementation(() => { throw new Error('not found'); });
        expect(getClaudeCodeVersion()).toBeNull();
    });

    it('should return null for unexpected output', () => {
        vi.spyOn(childProcess, 'execSync').mockReturnValue('unknown output');
        expect(getClaudeCodeVersion()).toBeNull();
    });
});

describe('isClaudeCodeVersionAtLeast', () => {
    it('should return true when version equals minimum', () => {
        vi.spyOn(childProcess, 'execSync').mockReturnValue('2.1.97 (Claude Code)\n');
        expect(isClaudeCodeVersionAtLeast('2.1.97')).toBe(true);
    });

    it('should return true when patch is higher', () => {
        vi.spyOn(childProcess, 'execSync').mockReturnValue('2.1.100 (Claude Code)\n');
        expect(isClaudeCodeVersionAtLeast('2.1.97')).toBe(true);
    });

    it('should return true when minor is higher', () => {
        vi.spyOn(childProcess, 'execSync').mockReturnValue('2.2.0 (Claude Code)\n');
        expect(isClaudeCodeVersionAtLeast('2.1.97')).toBe(true);
    });

    it('should return true when major is higher', () => {
        vi.spyOn(childProcess, 'execSync').mockReturnValue('3.0.0 (Claude Code)\n');
        expect(isClaudeCodeVersionAtLeast('2.1.97')).toBe(true);
    });

    it('should return false when version is lower', () => {
        vi.spyOn(childProcess, 'execSync').mockReturnValue('2.1.96 (Claude Code)\n');
        expect(isClaudeCodeVersionAtLeast('2.1.97')).toBe(false);
    });

    it('should return false when minor is lower', () => {
        vi.spyOn(childProcess, 'execSync').mockReturnValue('2.0.100 (Claude Code)\n');
        expect(isClaudeCodeVersionAtLeast('2.1.97')).toBe(false);
    });

    it('should return false when claude is not installed', () => {
        vi.spyOn(childProcess, 'execSync').mockImplementation(() => { throw new Error('not found'); });
        expect(isClaudeCodeVersionAtLeast('2.1.97')).toBe(false);
    });
});

describe('getPackageCommandAvailability', () => {
    const originalPath = process.env.PATH;

    afterEach(() => {
        process.env.PATH = originalPath;
    });

    // Minimal Linux images (Fedora, UBI, Arch without the which package) have no `which`
    it.skipIf(process.platform === 'win32')('finds package managers on PATH when there is no which command', () => {
        const binDir = path.join(testClaudeConfigDir, 'bin');
        fs.mkdirSync(path.join(binDir, 'bunx'), { recursive: true });
        fs.writeFileSync(path.join(binDir, 'npm'), '#!/bin/sh\n', { mode: 0o755 });
        fs.writeFileSync(path.join(binDir, 'npx'), '#!/bin/sh\n', { mode: 0o755 });
        fs.writeFileSync(path.join(binDir, 'bun'), '#!/bin/sh\n', { mode: 0o644 });
        process.env.PATH = binDir;
        vi.spyOn(childProcess, 'execFileSync').mockImplementation((command) => {
            throw Object.assign(new Error(`spawnSync ${command} ENOENT`), { code: 'ENOENT' });
        });

        expect(getPackageCommandAvailability()).toEqual({
            npm: true,
            npx: true,
            bun: false,
            bunx: false
        });
    });
});

describe('getVoiceConfig', () => {
    let testProjectDir = '';

    function writeRawUserLocalSettings(content: string): void {
        const settingsPath = path.join(testClaudeConfigDir, 'settings.local.json');
        fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
        fs.writeFileSync(settingsPath, content, 'utf-8');
    }

    function writeRawProjectSettings(content: string): void {
        const settingsPath = path.join(testProjectDir, '.claude', 'settings.json');
        fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
        fs.writeFileSync(settingsPath, content, 'utf-8');
    }

    function writeRawProjectLocalSettings(content: string): void {
        const settingsPath = path.join(testProjectDir, '.claude', 'settings.local.json');
        fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
        fs.writeFileSync(settingsPath, content, 'utf-8');
    }

    beforeEach(() => {
        testProjectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccstatusline-voice-project-'));
    });

    afterEach(() => {
        if (testProjectDir) {
            fs.rmSync(testProjectDir, { recursive: true, force: true });
        }
    });

    describe('user-global layer only', () => {
        it('returns null when no candidate file exists', () => {
            expect(getVoiceConfig(testProjectDir)).toBeNull();
        });

        it('returns { enabled: false } when settings.json has no voice field', () => {
            writeRawClaudeSettings(JSON.stringify({ effortLevel: 'high' }));
            expect(getVoiceConfig(testProjectDir)).toEqual({ enabled: false });
        });

        it('returns { enabled: true } when voice.enabled is true', () => {
            writeRawClaudeSettings(JSON.stringify({ voice: { enabled: true, mode: 'hold' } }));
            expect(getVoiceConfig(testProjectDir)).toEqual({ enabled: true });
        });

        it('returns { enabled: false } when voice.enabled is false', () => {
            writeRawClaudeSettings(JSON.stringify({ voice: { enabled: false, mode: 'hold' } }));
            expect(getVoiceConfig(testProjectDir)).toEqual({ enabled: false });
        });

        it('returns { enabled: false } when voice.enabled is missing but voice exists', () => {
            writeRawClaudeSettings(JSON.stringify({ voice: { mode: 'hold' } }));
            expect(getVoiceConfig(testProjectDir)).toEqual({ enabled: false });
        });

        it('treats malformed JSON as "no override"', () => {
            // Malformed file is silently skipped; with no other layers, no override is found
            // and we fall back to the Claude Code default of `enabled: false`. The file's mere
            // existence still flips the overall result away from `null`.
            writeRawClaudeSettings('{ this is not json');
            expect(getVoiceConfig(testProjectDir)).toEqual({ enabled: false });
        });

        it('treats unexpected voice shape as "no override"', () => {
            // voice is a string instead of an object — Zod schema fails, no override extracted.
            writeRawClaudeSettings(JSON.stringify({ voice: 'enabled' }));
            expect(getVoiceConfig(testProjectDir)).toEqual({ enabled: false });
        });

        it('respects CLAUDE_CONFIG_DIR env var', () => {
            writeRawClaudeSettings(JSON.stringify({ voice: { enabled: true } }));
            expect(getClaudeSettingsPath().startsWith(testClaudeConfigDir)).toBe(true);
            expect(getVoiceConfig(testProjectDir)).toEqual({ enabled: true });
        });
    });

    describe('layer precedence', () => {
        it('user-local overrides user-global', () => {
            writeRawClaudeSettings(JSON.stringify({ voice: { enabled: true } }));
            writeRawUserLocalSettings(JSON.stringify({ voice: { enabled: false } }));
            expect(getVoiceConfig(testProjectDir)).toEqual({ enabled: false });
        });

        it('project overrides user-local', () => {
            writeRawClaudeSettings(JSON.stringify({ voice: { enabled: false } }));
            writeRawUserLocalSettings(JSON.stringify({ voice: { enabled: false } }));
            writeRawProjectSettings(JSON.stringify({ voice: { enabled: true } }));
            expect(getVoiceConfig(testProjectDir)).toEqual({ enabled: true });
        });

        it('project-local overrides project', () => {
            writeRawProjectSettings(JSON.stringify({ voice: { enabled: true } }));
            writeRawProjectLocalSettings(JSON.stringify({ voice: { enabled: false } }));
            expect(getVoiceConfig(testProjectDir)).toEqual({ enabled: false });
        });

        it('layer without voice.enabled does not override a lower layer', () => {
            // user-global sets enabled:true, project layer has voice but no `enabled` field
            // → project should NOT clobber the user-global value.
            writeRawClaudeSettings(JSON.stringify({ voice: { enabled: true } }));
            writeRawProjectSettings(JSON.stringify({ voice: { mode: 'hold' } }));
            expect(getVoiceConfig(testProjectDir)).toEqual({ enabled: true });
        });

        it('malformed higher-priority layer does not clobber a lower layer', () => {
            writeRawClaudeSettings(JSON.stringify({ voice: { enabled: true } }));
            writeRawProjectLocalSettings('{ corrupt');
            expect(getVoiceConfig(testProjectDir)).toEqual({ enabled: true });
        });

        it('returns { enabled: false } when only project layer exists with voice but no enabled', () => {
            writeRawProjectSettings(JSON.stringify({ voice: { mode: 'hold' } }));
            expect(getVoiceConfig(testProjectDir)).toEqual({ enabled: false });
        });

        it('returns null when no candidate file exists in any layer', () => {
            // testProjectDir is freshly created and empty, testClaudeConfigDir too
            expect(getVoiceConfig(testProjectDir)).toBeNull();
        });

        it('full stack: project-local wins over all three lower layers', () => {
            writeRawClaudeSettings(JSON.stringify({ voice: { enabled: true } }));
            writeRawUserLocalSettings(JSON.stringify({ voice: { enabled: false } }));
            writeRawProjectSettings(JSON.stringify({ voice: { enabled: true } }));
            writeRawProjectLocalSettings(JSON.stringify({ voice: { enabled: false } }));
            expect(getVoiceConfig(testProjectDir)).toEqual({ enabled: false });
        });

        it('falls through layers without voice.enabled until it finds a defined value', () => {
            // user-global defines enabled:true; the three higher-priority layers exist but
            // contribute nothing usable (no voice field, only mode, or unrelated keys).
            writeRawClaudeSettings(JSON.stringify({ voice: { enabled: true } }));
            writeRawUserLocalSettings(JSON.stringify({ effortLevel: 'high' }));
            writeRawProjectSettings(JSON.stringify({ voice: { mode: 'hold' } }));
            writeRawProjectLocalSettings(JSON.stringify({ effortLevel: 'low' }));
            expect(getVoiceConfig(testProjectDir)).toEqual({ enabled: true });
        });
    });
});

describe('getSandboxConfig', () => {
    let testSandboxProjectDir = '';

    function writeRawUserLocalSettings(content: string): void {
        const settingsPath = path.join(testClaudeConfigDir, 'settings.local.json');
        fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
        fs.writeFileSync(settingsPath, content, 'utf-8');
    }

    function writeRawProjectSettings(content: string): void {
        const settingsPath = path.join(testSandboxProjectDir, '.claude', 'settings.json');
        fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
        fs.writeFileSync(settingsPath, content, 'utf-8');
    }

    function writeRawProjectLocalSettings(content: string): void {
        const settingsPath = path.join(testSandboxProjectDir, '.claude', 'settings.local.json');
        fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
        fs.writeFileSync(settingsPath, content, 'utf-8');
    }

    beforeEach(() => {
        testSandboxProjectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccstatusline-sandbox-project-'));
    });

    afterEach(() => {
        if (testSandboxProjectDir) {
            fs.rmSync(testSandboxProjectDir, { recursive: true, force: true });
        }
    });

    it('returns null when no candidate file exists', () => {
        expect(getSandboxConfig(testSandboxProjectDir)).toBeNull();
    });

    it('returns { enabled: false } when settings.json has no sandbox field', () => {
        writeRawClaudeSettings(JSON.stringify({ effortLevel: 'high' }));
        expect(getSandboxConfig(testSandboxProjectDir)).toEqual({ enabled: false });
    });

    it('returns { enabled: true } when sandbox.enabled is true', () => {
        writeRawClaudeSettings(JSON.stringify({ sandbox: { enabled: true } }));
        expect(getSandboxConfig(testSandboxProjectDir)).toEqual({ enabled: true });
    });

    it('returns { enabled: false } when sandbox.enabled is false', () => {
        writeRawClaudeSettings(JSON.stringify({ sandbox: { enabled: false } }));
        expect(getSandboxConfig(testSandboxProjectDir)).toEqual({ enabled: false });
    });

    it('returns { enabled: false } when sandbox exists but enabled is missing', () => {
        writeRawClaudeSettings(JSON.stringify({ sandbox: { network: { allowAll: true } } }));
        expect(getSandboxConfig(testSandboxProjectDir)).toEqual({ enabled: false });
    });

    it('treats malformed JSON as "no override"', () => {
        writeRawClaudeSettings('{ not json');
        expect(getSandboxConfig(testSandboxProjectDir)).toEqual({ enabled: false });
    });

    it('treats an unexpected sandbox shape as "no override"', () => {
        writeRawClaudeSettings(JSON.stringify({ sandbox: 'on' }));
        expect(getSandboxConfig(testSandboxProjectDir)).toEqual({ enabled: false });
    });

    it('respects CLAUDE_CONFIG_DIR env var', () => {
        writeRawClaudeSettings(JSON.stringify({ sandbox: { enabled: true } }));
        expect(getClaudeSettingsPath().startsWith(testClaudeConfigDir)).toBe(true);
        expect(getSandboxConfig(testSandboxProjectDir)).toEqual({ enabled: true });
    });

    it('project-local overrides project (where /sandbox writes)', () => {
        writeRawProjectSettings(JSON.stringify({ sandbox: { enabled: false } }));
        writeRawProjectLocalSettings(JSON.stringify({ sandbox: { enabled: true } }));
        expect(getSandboxConfig(testSandboxProjectDir)).toEqual({ enabled: true });
    });

    it('project overrides user-global', () => {
        writeRawClaudeSettings(JSON.stringify({ sandbox: { enabled: false } }));
        writeRawProjectSettings(JSON.stringify({ sandbox: { enabled: true } }));
        expect(getSandboxConfig(testSandboxProjectDir)).toEqual({ enabled: true });
    });

    it('user-local overrides user-global', () => {
        writeRawClaudeSettings(JSON.stringify({ sandbox: { enabled: true } }));
        writeRawUserLocalSettings(JSON.stringify({ sandbox: { enabled: false } }));
        expect(getSandboxConfig(testSandboxProjectDir)).toEqual({ enabled: false });
    });

    it('a layer without sandbox.enabled does not clobber a lower layer', () => {
        writeRawClaudeSettings(JSON.stringify({ sandbox: { enabled: true } }));
        writeRawProjectSettings(JSON.stringify({ sandbox: { network: {} } }));
        expect(getSandboxConfig(testSandboxProjectDir)).toEqual({ enabled: true });
    });

    it('a malformed higher-priority layer does not clobber a defined lower layer', () => {
        writeRawClaudeSettings(JSON.stringify({ sandbox: { enabled: true } }));
        writeRawProjectLocalSettings('{ corrupt');
        expect(getSandboxConfig(testSandboxProjectDir)).toEqual({ enabled: true });
    });

    it('falls through layers without sandbox.enabled until it finds a defined value', () => {
        writeRawClaudeSettings(JSON.stringify({ sandbox: { enabled: true } }));
        writeRawUserLocalSettings(JSON.stringify({ effortLevel: 'high' }));
        writeRawProjectSettings(JSON.stringify({ sandbox: { network: {} } }));
        writeRawProjectLocalSettings(JSON.stringify({ effortLevel: 'low' }));
        expect(getSandboxConfig(testSandboxProjectDir)).toEqual({ enabled: true });
    });
});

function writeSessionFile(name: string, content: string): void {
    const sessionsDir = path.join(testClaudeConfigDir, 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(path.join(sessionsDir, name), content, 'utf-8');
}

describe('getRemoteControlStatus', () => {
    it('returns null without a session id', () => {
        writeSessionFile('1.json', JSON.stringify({ sessionId: '', bridgeSessionId: 'bridge-1' }));

        expect(getRemoteControlStatus(undefined)).toBeNull();
        expect(getRemoteControlStatus('')).toBeNull();
    });

    it('returns null when the sessions directory does not exist', () => {
        expect(getRemoteControlStatus('session-a')).toBeNull();
    });

    it('returns { enabled: true } when the matching session has a bridge attached', () => {
        writeSessionFile('100.json', JSON.stringify({ sessionId: 'session-b', bridgeSessionId: 'bridge-b' }));
        writeSessionFile('200.json', JSON.stringify({ sessionId: 'session-a', bridgeSessionId: 'bridge-a' }));

        expect(getRemoteControlStatus('session-a')).toEqual({ enabled: true });
    });

    it.each([
        { name: 'null', manifest: { sessionId: 'session-a', bridgeSessionId: null } },
        { name: 'empty', manifest: { sessionId: 'session-a', bridgeSessionId: '' } },
        { name: 'missing', manifest: { sessionId: 'session-a' } }
    ])('returns { enabled: false } when the matching session\'s bridge id is $name', ({ manifest }) => {
        writeSessionFile('100.json', JSON.stringify(manifest));

        expect(getRemoteControlStatus('session-a')).toEqual({ enabled: false });
    });

    it('returns null when no readable, well-formed manifest matches the session', () => {
        const matching = JSON.stringify({ sessionId: 'session-a', bridgeSessionId: 'bridge-a' });
        // Only .json files are manifests.
        writeSessionFile('notes.txt', matching);
        // Unreadable as a file.
        fs.mkdirSync(path.join(testClaudeConfigDir, 'sessions', 'dir.json'));
        writeSessionFile('broken.json', '{ "sessionId": "session-a"');
        writeSessionFile('wrong-shape.json', JSON.stringify({ sessionId: 'session-a', bridgeSessionId: 7 }));
        writeSessionFile('other.json', JSON.stringify({ sessionId: 'session-b', bridgeSessionId: 'bridge-b' }));

        expect(getRemoteControlStatus('session-a')).toBeNull();
    });

    it('reads the most recently updated manifest when a session id appears twice', () => {
        writeSessionFile('100.json', JSON.stringify({ sessionId: 'session-a', bridgeSessionId: 'bridge-a', updatedAt: 2000 }));
        writeSessionFile('200.json', JSON.stringify({ sessionId: 'session-a', bridgeSessionId: null, updatedAt: 1000 }));

        expect(getRemoteControlStatus('session-a')).toEqual({ enabled: true });
    });

    it('ignores a wrong-typed name or updatedAt', () => {
        writeSessionFile('100.json', JSON.stringify({ sessionId: 'session-a', bridgeSessionId: 'bridge-a', name: 7, updatedAt: '2026-11-30' }));

        expect(getRemoteControlStatus('session-a')).toEqual({ enabled: true });
    });
});

describe('getAgentName', () => {
    it('returns null without a session id', () => {
        writeSessionFile('1.json', JSON.stringify({ sessionId: '', name: 'agent-1' }));

        expect(getAgentName(undefined)).toBeNull();
    });

    it('returns null when the sessions directory does not exist', () => {
        expect(getAgentName('session-a')).toBeNull();
    });

    it('returns the name of the matching session', () => {
        writeSessionFile('100.json', JSON.stringify({ sessionId: 'session-b', name: 'other-project-12' }));
        writeSessionFile('200.json', JSON.stringify({ sessionId: 'session-a', name: 'my-project-42' }));

        expect(getAgentName('session-a')).toBe('my-project-42');
    });

    it.each([
        { name: 'missing', manifest: { sessionId: 'session-a' } },
        { name: 'empty', manifest: { sessionId: 'session-a', name: '' } }
    ])('returns null when the matching session\'s name is $name', ({ manifest }) => {
        writeSessionFile('100.json', JSON.stringify(manifest));

        expect(getAgentName('session-a')).toBeNull();
    });

    it('prefers the most recently updated manifest, treating a missing updatedAt as oldest', () => {
        writeSessionFile('100.json', JSON.stringify({ sessionId: 'session-a', name: 'undated-name-1' }));
        writeSessionFile('200.json', JSON.stringify({ sessionId: 'session-a', name: 'renamed-agent', updatedAt: 2000 }));
        writeSessionFile('300.json', JSON.stringify({ sessionId: 'session-a', name: 'stale-name-3', updatedAt: 1000 }));

        expect(getAgentName('session-a')).toBe('renamed-agent');
    });

    it('skips manifests that are not objects or are malformed', () => {
        writeSessionFile('100.json', 'null');
        writeSessionFile('200.json', '5');
        writeSessionFile('300.json', '{ "sessionId": "session-a"');
        writeSessionFile('400.json', JSON.stringify({ sessionId: 'session-a', name: 7 }));
        writeSessionFile('500.abc.key', 'session-a');

        expect(getAgentName('session-a')).toBeNull();
    });
});
