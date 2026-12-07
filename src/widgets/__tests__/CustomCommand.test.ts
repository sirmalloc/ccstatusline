import { render } from 'ink';
import type { SpawnSyncReturns } from 'node:child_process';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import stripAnsi from 'strip-ansi';
import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi
} from 'vitest';

import { forceInkColors } from '../../tui/__tests__/helpers/ink-colors';
import { waitFor } from '../../tui/__tests__/helpers/wait-for-ink';
import type { RenderContext } from '../../types/RenderContext';
import type { Settings } from '../../types/Settings';
import { StatusJSONSchema } from '../../types/StatusJSON';
import type { WidgetItem } from '../../types/Widget';
import {
    getVisibleText,
    getVisibleWidth
} from '../../utils/ansi';
import type { CustomCommandRequest } from '../../utils/custom-command';
import { clearCustomCommandCache } from '../../utils/custom-command';
import { CustomCommandWidget } from '../CustomCommand';

// Mock the process boundary: echo back whatever is handed to stdin, the way
// `cat` would. The widget output then IS the JSON it sent, so we can assert
// exactly what the custom command received, without spawning a subprocess.
vi.mock('node:child_process', () => ({
    execSync: vi.fn(),
    execFileSync: vi.fn(),
    spawnSync: vi.fn()
}));

const mockSpawnSync = spawnSync as unknown as {
    mock: { calls: unknown[][] };
    mockImplementation: (impl: (command: string, args: string[], options: { input?: string }) => SpawnSyncReturns<string>) => void;
};

const ORIGINAL_HOME = process.env.HOME;
const ORIGINAL_USERPROFILE = process.env.USERPROFILE;
const tempPaths: string[] = [];

function echoStdin(): void {
    mockSpawnSync.mockImplementation((_command, _args, options) => {
        const request = JSON.parse(options.input ?? '{}') as CustomCommandRequest;

        return {
            pid: 4242,
            output: [],
            stdout: JSON.stringify({ status: 'ok', stdout: request.input }),
            stderr: '',
            status: 0,
            signal: null
        };
    });
}

function respondWith(stdout: string): void {
    mockSpawnSync.mockImplementation(() => ({
        pid: 4242,
        output: [],
        stdout: JSON.stringify({ status: 'ok', stdout }),
        stderr: '',
        status: 0,
        signal: null
    }));
}

function hasLoneSurrogate(text: string): boolean {
    return Array.from(text).some(char => /^[\uD800-\uDFFF]$/.test(char));
}

function useTempHome(): void {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ccstatusline-widget-home-'));
    tempPaths.push(home);
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    vi.spyOn(os, 'homedir').mockReturnValue(home);
}

class MockTtyStream extends PassThrough {
    isTTY = true;
    columns = 120;
    rows = 40;

    setRawMode() {
        return this;
    }

    ref() {
        return this;
    }

    unref() {
        return this;
    }
}

interface CapturedWriteStream extends NodeJS.WriteStream { getOutput: () => string }

function createMockStdin(): NodeJS.ReadStream {
    return new MockTtyStream() as unknown as NodeJS.ReadStream;
}

function createMockStdout(): CapturedWriteStream {
    const stream = new MockTtyStream();
    const chunks: string[] = [];

    stream.on('data', (chunk: Buffer | string) => {
        chunks.push(chunk.toString());
    });

    return Object.assign(stream as unknown as NodeJS.WriteStream, {
        getOutput() {
            return chunks.join('');
        }
    });
}

describe('CustomCommandWidget', () => {
    const widget = new CustomCommandWidget();

    const settings: Settings = {
        version: 3,
        lines: [],
        colorLevel: 2,
        defaultPadding: ' ',
        defaultPaddingSide: 'both',
        inheritSeparatorColors: false,
        globalBold: false,
        gitCacheTtlSeconds: 5,
        terminalWidthCacheTtlSeconds: 5,
        customCommandCacheTtlSeconds: 0,
        minimalistMode: false,
        powerline: {
            enabled: false,
            separators: [],
            separatorInvertBackground: [],
            startCaps: [],
            endCaps: [],
            autoAlign: false,
            continueThemeAcrossLines: false
        }
    };

    const createItem = (): WidgetItem => ({
        id: 'test',
        type: 'custom-command',
        commandPath: 'echo'
    });

    // The TTL reaches the widget through the render context, the same route the
    // git cache TTL takes.
    const createContext = (
        terminalWidth: number | null | undefined,
        customCommandCacheTtlSeconds = 0
    ): RenderContext => ({
        data: { model: { display_name: 'Sonnet' } },
        terminalWidth,
        customCommandCacheTtlSeconds,
        isPreview: false
    });

    const renderParsed = (terminalWidth: number | null | undefined): Record<string, unknown> => {
        const output = widget.render(createItem(), createContext(terminalWidth), settings);
        if (output === null)
            throw new Error('expected command output');
        return JSON.parse(output) as Record<string, unknown>;
    };

    beforeEach(() => {
        vi.clearAllMocks();
        clearCustomCommandCache();
        echoStdin();
    });

    afterEach(() => {
        clearCustomCommandCache();
        vi.restoreAllMocks();
        if (ORIGINAL_HOME === undefined) {
            delete process.env.HOME;
        } else {
            process.env.HOME = ORIGINAL_HOME;
        }
        if (ORIGINAL_USERPROFILE === undefined) {
            delete process.env.USERPROFILE;
        } else {
            process.env.USERPROFILE = ORIGINAL_USERPROFILE;
        }

        while (tempPaths.length > 0) {
            const tempPath = tempPaths.pop();
            if (tempPath) {
                fs.rmSync(tempPath, { recursive: true, force: true });
            }
        }
    });

    it('includes terminal_width in the JSON piped to the command', () => {
        expect(renderParsed(142).terminal_width).toBe(142);
    });

    it('still passes through the existing data fields', () => {
        const model = renderParsed(142).model as { display_name?: string } | undefined;
        expect(model?.display_name).toBe('Sonnet');
    });

    it('pipes Claude Code\'s JSON as it arrived, not the validated copy', () => {
        const rawData = {
            model: { id: 'claude-opus-4-6', display_name: 'Opus', family: 'opus' },
            workspace: { current_dir: '/p', project_dir: '/p', added_dirs: ['/extra'], git_worktree: 'wt' },
            cost: { total_cost_usd: '1.5' }
        };
        const context: RenderContext = { ...createContext(142), data: StatusJSONSchema.parse(rawData), rawData };

        const output = widget.render(createItem(), context, settings);

        expect(JSON.parse(output ?? '{}')).toEqual({ ...rawData, terminal_width: 142 });
    });

    it('omits terminal_width when the width is unknown', () => {
        expect(renderParsed(null)).not.toHaveProperty('terminal_width');
    });

    it.each([
        ['color codes around an empty value', '\x1b[32m\x1b[0m'],
        ['a link with no text', '\x1b]8;;https://example.com\x1b\\\x1b]8;;\x1b\\']
    ])('renders nothing when preserved output is only %s', (_case, stdout) => {
        respondWith(stdout);

        expect(widget.render({ ...createItem(), preserveColors: true }, createContext(200), settings)).toBeNull();
    });

    it('runs the command on every render when no cache TTL is configured', () => {
        renderParsed(142);
        renderParsed(142);

        expect(mockSpawnSync.mock.calls).toHaveLength(2);
    });

    it('reuses command output across renders within the configured TTL', () => {
        useTempHome();

        const first = widget.render(createItem(), createContext(142, 5), settings);
        const second = widget.render(createItem(), createContext(142, 5), settings);

        expect(second).toBe(first);
        expect(mockSpawnSync.mock.calls).toHaveLength(1);
    });

    it('runs the command again when the terminal width changes', () => {
        useTempHome();

        widget.render(createItem(), createContext(80, 5), settings);
        widget.render(createItem(), createContext(200, 5), settings);

        expect(mockSpawnSync.mock.calls).toHaveLength(2);
    });

    it('uses a per-widget TTL when the global TTL is off, then reruns after it expires', () => {
        const originalNow = Date.now;
        let now = 10_000;
        Date.now = () => now;
        try {
            const item = { ...createItem(), ttlMs: 500 };
            const context = createContext(142, 0);

            widget.render(item, context, settings);
            now += 499;
            widget.render(item, context, settings);
            expect(mockSpawnSync.mock.calls).toHaveLength(1);

            now += 2;
            widget.render(item, context, settings);
            expect(mockSpawnSync.mock.calls).toHaveLength(2);
        } finally {
            Date.now = originalNow;
        }
    });

    it('does not cache a widget whose TTL is 0 even when the global TTL is set', () => {
        const item = { ...createItem(), ttlMs: 0 };
        widget.render(item, createContext(142, 5), settings);
        widget.render(item, createContext(142, 5), settings);

        expect(mockSpawnSync.mock.calls).toHaveLength(2);
    });

    it('drops the charset escape in a tput reset when colours are not preserved', () => {
        // `tput sgr0` prints ESC ( B, then ESC [ m
        respondWith('\x1b[32mOK\x1b(B\x1b[m done');

        expect(widget.render(createItem(), createContext(200), settings)).toBe('OK done');
    });
    describe('maxWidth truncation', () => {
        const SGR_ORANGE = '\x1b[38;5;208m';
        const SGR_RESET = '\x1b[0m';

        const renderWith = (stdout: string, item: Partial<WidgetItem>): string | null => {
            respondWith(stdout);
            return widget.render({ ...createItem(), ...item }, createContext(200), settings);
        };

        it('truncates coloured preserveColors output by visible width and closes the colour', () => {
            const output = renderWith(`${SGR_ORANGE}feature/login-refactor${SGR_RESET}`, { preserveColors: true, maxWidth: 20 }) ?? '';

            expect(getVisibleText(output)).toBe('feature/login-ref...');
            expect(getVisibleWidth(output)).toBe(20);
            expect(output.startsWith(SGR_ORANGE)).toBe(true);
            expect(output.endsWith(SGR_RESET)).toBe(true);
        });

        it('closes an 8-bit colour the truncation cut off', () => {
            const output = renderWith('\x9b38;5;208mfeature/login-refactor\x9b0m', { preserveColors: true, maxWidth: 20 }) ?? '';

            expect(getVisibleText(output)).toBe('feature/login-ref...');
            expect(output.endsWith(SGR_RESET)).toBe(true);
        });

        it('closes a colour written with colons that the truncation cut off', () => {
            const output = renderWith('\x1b[38:5:208mfeature/login-refactor\x1b[0m', { preserveColors: true, maxWidth: 20 }) ?? '';

            expect(getVisibleText(output)).toBe('feature/login-ref...');
            expect(output.endsWith(SGR_RESET)).toBe(true);
        });

        it('never cuts preserveColors output in the middle of an escape sequence', () => {
            const output = renderWith(`${SGR_ORANGE}feature/login-refactor${SGR_RESET}`, { preserveColors: true, maxWidth: 10 }) ?? '';

            expect(getVisibleText(output)).toBe('feature...');
            expect(output.startsWith(SGR_ORANGE)).toBe(true);
        });

        it('leaves coloured output that fits alone', () => {
            const stdout = `${SGR_ORANGE}main${SGR_RESET}`;

            expect(renderWith(stdout, { preserveColors: true, maxWidth: 20 })).toBe(stdout);
        });

        it('truncates wide characters by display columns', () => {
            const output = renderWith('中'.repeat(20), { maxWidth: 20 }) ?? '';

            expect(getVisibleWidth(output)).toBeLessThanOrEqual(20);
            expect(output).toBe(`${'中'.repeat(8)}...`);
        });

        it('never splits a surrogate pair', () => {
            const output = renderWith('😀'.repeat(15), { maxWidth: 20 }) ?? '';

            expect(hasLoneSurrogate(output)).toBe(false);
            expect(getVisibleWidth(output)).toBeLessThanOrEqual(20);
            expect(output).toBe(`${'😀'.repeat(8)}...`);
        });

        it('still truncates plain output with an ellipsis', () => {
            expect(renderWith('feature/login-refactor', { maxWidth: 20 })).toBe('feature/login-ref...');
        });

        it('counts a tab as one column, the space the renderer prints for it', () => {
            expect(renderWith('0\t3 ahead/behind', { maxWidth: 10 })).toBe('0\t3 ahe...');
        });
    });

    describe('command editor', () => {
        function renderCommandEditor() {
            const stdin = createMockStdin();
            const stdout = createMockStdout();
            const stderr = createMockStdout();
            const onComplete = vi.fn();
            const instance = render(
                widget.renderEditor({
                    widget: { id: 'test', type: 'custom-command' },
                    onComplete,
                    onCancel: vi.fn(),
                    action: 'edit-command'
                }),
                {
                    stdin,
                    stdout,
                    stderr,
                    debug: true,
                    exitOnCtrlC: false,
                    patchConsole: false
                }
            );

            return {
                stdin,
                onComplete,
                output: () => stripAnsi(stdout.getOutput()),
                rawOutput: () => stdout.getOutput(),
                cleanup: () => {
                    instance.unmount();
                    instance.cleanup();
                    stdin.destroy();
                    stdout.destroy();
                    stderr.destroy();
                }
            };
        }

        const LEFT = '\x1b[D';
        const RIGHT = '\x1b[C';

        it.each([
            ['Backspace deletes', ['\x7f'], 'echo '],
            ['Left steps over', [LEFT, 'x'], 'echo x\u{1F680}'],
            ['Right steps over', [LEFT, LEFT, RIGHT, 'x'], 'echo x\u{1F680}'],
            ['Delete deletes', [LEFT, '\x1b[3~'], 'echo ']
        ])('%s an emoji whole', async (_case, keys, expected) => {
            const editor = renderCommandEditor();

            try {
                await waitFor(() => {
                    expect(editor.output()).toContain('Enter command path:');
                });
                editor.stdin.write('echo \u{1F680}');
                await waitFor(() => {
                    expect(editor.output()).toContain('Enter command path: echo \u{1F680}');
                });

                // Each key moves the cursor or changes the command, so each
                // waits for the redraw before the next one goes out
                for (const key of keys) {
                    const drawn = editor.output().length;
                    editor.stdin.write(key);
                    await waitFor(() => {
                        expect(editor.output().length).toBeGreaterThan(drawn);
                    });
                }
                editor.stdin.write('\r');
                await waitFor(() => {
                    expect(editor.onComplete).toHaveBeenCalledTimes(1);
                });
                expect(editor.onComplete.mock.calls[0]?.[0]).toMatchObject({ commandPath: expected });
            } finally {
                editor.cleanup();
            }
        });

        it('draws the whole emoji under the cursor', async () => {
            // Without colors the cursor cell has no codes around it, so a
            // split emoji would rejoin in the frame and look whole
            const colors = await forceInkColors();
            const editor = renderCommandEditor();

            try {
                await waitFor(() => {
                    expect(editor.output()).toContain('Enter command path:');
                });
                editor.stdin.write('echo \u{1F680}');
                await waitFor(() => {
                    expect(editor.output()).toContain('Enter command path: echo \u{1F680}');
                });
                editor.stdin.write(LEFT);
                await waitFor(() => {
                    expect(editor.rawOutput()).toContain(`echo ${colors.chalk.bgGray.black('\u{1F680}')}`);
                });
                expect(editor.rawOutput()).not.toContain('\uFFFD');
            } finally {
                editor.cleanup();
                colors.restore();
            }
        });
    });
});
