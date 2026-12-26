import { render } from 'ink';
import { PassThrough } from 'node:stream';
import React from 'react';
import {
    describe,
    expect,
    it,
    vi
} from 'vitest';

import type { BlockForecastMode } from '../../../types/Settings';
import { waitFor } from '../../__tests__/helpers/wait-for-ink';
import {
    RefreshIntervalMenu,
    buildConfigureStatusLineItems,
    validateCustomCommandCacheTtlInput,
    validateGitCacheTtlInput,
    validateRefreshIntervalInput,
    validateTerminalWidthCacheTtlInput
} from '../RefreshIntervalMenu';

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

interface CapturedWriteStream extends NodeJS.WriteStream {
    clearOutput: () => void;
    getOutput: () => string;
}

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
        clearOutput() {
            chunks.length = 0;
        },
        getOutput() {
            return chunks.join('');
        }
    });
}

// Sends one key and waits for the redraw it causes to show the expected text
async function press(stdin: NodeJS.ReadStream, stdout: CapturedWriteStream, key: string, expected: string | RegExp): Promise<void> {
    stdout.clearOutput();
    stdin.write(key);
    await waitFor(() => {
        expect(stdout.getOutput()).toMatch(expected);
    });
}

// The menu row marker, the row's icon, then its label
function selected(label: string): RegExp {
    return new RegExp(`▶\\s+\\S+\\s+${label}`);
}

describe('validateRefreshIntervalInput', () => {
    it('should accept empty string (remove interval)', () => {
        expect(validateRefreshIntervalInput('')).toBeNull();
    });

    it('should accept valid values within range', () => {
        expect(validateRefreshIntervalInput('1')).toBeNull();
        expect(validateRefreshIntervalInput('10')).toBeNull();
        expect(validateRefreshIntervalInput('30')).toBeNull();
        expect(validateRefreshIntervalInput('60')).toBeNull();
    });

    it('should reject values below minimum', () => {
        expect(validateRefreshIntervalInput('0')).toContain('Minimum');
    });

    it('should reject values above maximum', () => {
        expect(validateRefreshIntervalInput('61')).toContain('Maximum');
    });

    it('should reject non-numeric input', () => {
        expect(validateRefreshIntervalInput('abc')).toContain('valid number');
    });
});

describe('validateGitCacheTtlInput', () => {
    it('should accept valid values within range', () => {
        expect(validateGitCacheTtlInput('0')).toBeNull();
        expect(validateGitCacheTtlInput('5')).toBeNull();
        expect(validateGitCacheTtlInput('60')).toBeNull();
    });

    it('should reject values outside the range', () => {
        expect(validateGitCacheTtlInput('-1')).toContain('Minimum');
        expect(validateGitCacheTtlInput('61')).toContain('Maximum');
    });

    it('should reject empty and non-numeric input', () => {
        expect(validateGitCacheTtlInput('')).toContain('valid number');
        expect(validateGitCacheTtlInput('abc')).toContain('valid number');
    });
});

describe('validateCustomCommandCacheTtlInput', () => {
    it('should accept valid values within range', () => {
        expect(validateCustomCommandCacheTtlInput('0')).toBeNull();
        expect(validateCustomCommandCacheTtlInput('5')).toBeNull();
        expect(validateCustomCommandCacheTtlInput('60')).toBeNull();
    });

    it('should reject values outside the range', () => {
        expect(validateCustomCommandCacheTtlInput('-1')).toContain('Minimum');
        expect(validateCustomCommandCacheTtlInput('61')).toContain('Maximum');
    });

    it('should reject empty and non-numeric input', () => {
        expect(validateCustomCommandCacheTtlInput('')).toContain('valid number');
        expect(validateCustomCommandCacheTtlInput('abc')).toContain('valid number');
    });

    it('should name the field it rejects', () => {
        expect(validateCustomCommandCacheTtlInput('61')).toContain('custom command cache TTL');
    });
});

describe('buildConfigureStatusLineItems', () => {
    it('should show (not set) when interval is null and supported', () => {
        const items = buildConfigureStatusLineItems(null, true, 5, 5, 5);
        expect(items[0]?.sublabel).toBe('(not set)');
    });

    it('should show seconds for set intervals', () => {
        const items = buildConfigureStatusLineItems(10, true, 5, 5, 5);
        expect(items[0]?.sublabel).toBe('(10s)');
    });

    it('should show seconds for small values', () => {
        const items = buildConfigureStatusLineItems(1, true, 5, 5, 5);
        expect(items[0]?.sublabel).toBe('(1s)');
    });

    it('should show version requirement when not supported', () => {
        const items = buildConfigureStatusLineItems(null, false, 5, 5, 5);
        expect(items[0]?.sublabel).toContain('requires Claude Code');
        expect(items[0]?.disabled).toBe(true);
    });

    it('should not be disabled when supported', () => {
        const items = buildConfigureStatusLineItems(10, true, 5, 5, 5);
        expect(items[0]?.disabled).toBeFalsy();
    });

    it('should ask for an install before the refresh interval, keeping the other settings editable', () => {
        const items = buildConfigureStatusLineItems(10, true, 5, 5, 5, false);
        expect(items[0]?.sublabel).toBe('(install first)');
        expect(items[0]?.disabled).toBe(true);
        expect(items.slice(1).map(item => item.disabled)).toEqual([undefined, undefined, undefined, undefined]);

        // An install wouldn't help an older Claude Code
        expect(buildConfigureStatusLineItems(null, false, 5, 5, 5, false)[0]?.sublabel).toContain('requires Claude Code');
    });

    it('should show the configured Git cache TTL', () => {
        const items = buildConfigureStatusLineItems(10, true, 5, 5, 5);
        expect(items[1]?.label).toContain('Git Cache TTL');
        expect(items[1]?.sublabel).toBe('(5s)');
    });

    it('should describe zero Git cache TTL as mtime-only', () => {
        const items = buildConfigureStatusLineItems(10, true, 0, 5, 5);
        expect(items[1]?.sublabel).toBe('(mtime only)');
    });

    it('should show the configured custom command cache TTL', () => {
        const items = buildConfigureStatusLineItems(10, true, 5, 3, 5);
        expect(items[2]?.label).toContain('Custom Command Cache TTL');
        expect(items[2]?.sublabel).toBe('(3s)');
    });

    it('should describe zero custom command cache TTL as disabled', () => {
        const items = buildConfigureStatusLineItems(10, true, 5, 0, 5);
        expect(items[2]?.sublabel).toBe('(disabled)');
    });

    it('should show the configured Terminal Width cache TTL', () => {
        const items = buildConfigureStatusLineItems(10, true, 5, 5, 30);
        expect(items[3]?.label).toContain('Terminal Width Cache TTL');
        expect(items[3]?.sublabel).toBe('(30s)');
    });

    it('should describe zero Terminal Width cache TTL as disabled', () => {
        const items = buildConfigureStatusLineItems(10, true, 5, 5, 0);
        expect(items[3]?.sublabel).toBe('(disabled)');
    });

    it('should show the block forecast mode, standard by default', () => {
        const items = buildConfigureStatusLineItems(10, true, 5, 5, 5);
        expect(items[4]?.label).toContain('Block Forecast Mode');
        expect(items[4]?.sublabel).toBe('(Standard 30m)');
        expect(buildConfigureStatusLineItems(10, true, 5, 5, 5, true, 'trapezoid')[4]?.sublabel).toBe('(Trapezoid 25-35m)');
    });
});

describe('validateTerminalWidthCacheTtlInput', () => {
    it('should accept valid values within range', () => {
        expect(validateTerminalWidthCacheTtlInput('0')).toBeNull();
        expect(validateTerminalWidthCacheTtlInput('5')).toBeNull();
        expect(validateTerminalWidthCacheTtlInput('300')).toBeNull();
    });

    it('should reject values outside the range', () => {
        expect(validateTerminalWidthCacheTtlInput('-1')).toContain('Minimum');
        expect(validateTerminalWidthCacheTtlInput('301')).toContain('Maximum');
    });

    it('should reject empty and non-numeric input', () => {
        expect(validateTerminalWidthCacheTtlInput('')).toContain('valid number');
        expect(validateTerminalWidthCacheTtlInput('abc')).toContain('valid number');
    });
});

describe('RefreshIntervalMenu', () => {
    it('saves a three-digit Terminal Width cache TTL without changing the other settings', async () => {
        const stdin = createMockStdin();
        const stdout = createMockStdout();
        const stderr = createMockStdout();
        const onUpdate = vi.fn();
        const onGitCacheTtlUpdate = vi.fn();
        const onCustomCommandCacheTtlUpdate = vi.fn();
        const onTerminalWidthCacheTtlUpdate = vi.fn();
        const instance = render(
            React.createElement(RefreshIntervalMenu, {
                currentInterval: 10,
                supportsRefreshInterval: true,
                gitCacheTtlSeconds: 5,
                customCommandCacheTtlSeconds: 0,
                terminalWidthCacheTtlSeconds: 5,
                onUpdate,
                onGitCacheTtlUpdate,
                onCustomCommandCacheTtlUpdate,
                onTerminalWidthCacheTtlUpdate,
                onBack: vi.fn()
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

        try {
            await waitFor(() => {
                expect(stdout.getOutput()).toMatch(selected('Refresh Interval'));
            });
            for (const label of ['Git Cache TTL', 'Custom Command Cache TTL', 'Terminal Width Cache TTL']) {
                await press(stdin, stdout, '\u001B[B', selected(label));
            }
            await press(stdin, stdout, '\r', 'Enter Terminal Width cache TTL in seconds (0-300):');
            expect(stdout.getOutput()).toContain('no TTY detected');

            await press(stdin, stdout, '\u007F', 'Enter Terminal Width cache TTL');
            await press(stdin, stdout, '300', '300');
            stdin.write('\r');
            await waitFor(() => {
                expect(onTerminalWidthCacheTtlUpdate).toHaveBeenCalledWith(300);
            });
            expect(onGitCacheTtlUpdate).not.toHaveBeenCalled();
            expect(onCustomCommandCacheTtlUpdate).not.toHaveBeenCalled();
            expect(onUpdate).not.toHaveBeenCalled();
        } finally {
            instance.unmount();
            instance.cleanup();
            stdin.destroy();
            stdout.destroy();
            stderr.destroy();
        }
    });

    it('keeps an unset interval empty when reopening the editor', async () => {
        const stdin = createMockStdin();
        const stdout = createMockStdout();
        const stderr = createMockStdout();
        const onUpdate = vi.fn();
        const onBack = vi.fn();
        const instance = render(
            React.createElement(RefreshIntervalMenu, {
                currentInterval: null,
                supportsRefreshInterval: true,
                gitCacheTtlSeconds: 5,
                customCommandCacheTtlSeconds: 5,
                terminalWidthCacheTtlSeconds: 5,
                onUpdate,
                onGitCacheTtlUpdate: vi.fn(),
                onCustomCommandCacheTtlUpdate: vi.fn(),
                onTerminalWidthCacheTtlUpdate: vi.fn(),
                onBack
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

        try {
            await waitFor(() => {
                expect(stdout.getOutput()).toMatch(selected('Refresh Interval'));
            });
            await press(stdin, stdout, '\r', 'Enter refresh interval in seconds (1-60):');
            expect(stdout.getOutput()).not.toContain('10s');

            stdin.write('\r');
            await waitFor(() => {
                expect(onUpdate).toHaveBeenCalledWith(null);
            });
        } finally {
            instance.unmount();
            instance.cleanup();
            stdin.destroy();
            stdout.destroy();
            stderr.destroy();
        }
    });

    it('shows helper text while editing Git cache TTL and saves updates', async () => {
        const stdin = createMockStdin();
        const stdout = createMockStdout();
        const stderr = createMockStdout();
        const onUpdate = vi.fn();
        const onGitCacheTtlUpdate = vi.fn();
        const onBack = vi.fn();
        const instance = render(
            React.createElement(RefreshIntervalMenu, {
                currentInterval: 10,
                supportsRefreshInterval: true,
                gitCacheTtlSeconds: 0,
                customCommandCacheTtlSeconds: 5,
                terminalWidthCacheTtlSeconds: 5,
                onUpdate,
                onGitCacheTtlUpdate,
                onCustomCommandCacheTtlUpdate: vi.fn(),
                onTerminalWidthCacheTtlUpdate: vi.fn(),
                onBack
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

        try {
            await waitFor(() => {
                expect(stdout.getOutput()).toMatch(selected('Refresh Interval'));
            });
            await press(stdin, stdout, '\u001B[B', selected('Git Cache TTL'));
            await press(stdin, stdout, '\r', 'Enter Git cache TTL in seconds (0-60):');
            expect(stdout.getOutput()).toContain('unstaged and untracked working-tree changes');

            stdin.write('\r');
            await waitFor(() => {
                expect(onGitCacheTtlUpdate).toHaveBeenCalledWith(0);
            });
            expect(onUpdate).not.toHaveBeenCalled();
        } finally {
            instance.unmount();
            instance.cleanup();
            stdin.destroy();
            stdout.destroy();
            stderr.destroy();
        }
    });

    it('edits the custom command cache TTL without touching the Git cache TTL', async () => {
        const stdin = createMockStdin();
        const stdout = createMockStdout();
        const stderr = createMockStdout();
        const onGitCacheTtlUpdate = vi.fn();
        const onCustomCommandCacheTtlUpdate = vi.fn();
        const instance = render(
            React.createElement(RefreshIntervalMenu, {
                currentInterval: 10,
                supportsRefreshInterval: true,
                gitCacheTtlSeconds: 5,
                customCommandCacheTtlSeconds: 0,
                terminalWidthCacheTtlSeconds: 5,
                onUpdate: vi.fn(),
                onGitCacheTtlUpdate,
                onCustomCommandCacheTtlUpdate,
                onTerminalWidthCacheTtlUpdate: vi.fn(),
                onBack: vi.fn()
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

        try {
            await waitFor(() => {
                expect(stdout.getOutput()).toMatch(selected('Refresh Interval'));
            });
            await press(stdin, stdout, '\u001B[B', selected('Git Cache TTL'));
            await press(stdin, stdout, '\u001B[B', selected('Custom Command Cache TTL'));
            await press(stdin, stdout, '\r', 'Enter custom command cache TTL in seconds (0-60):');
            expect(stdout.getOutput()).toContain('how often they spawn a shell');

            await press(stdin, stdout, '7', 'Enter custom command cache TTL');
            stdin.write('\r');
            await waitFor(() => {
                expect(onCustomCommandCacheTtlUpdate).toHaveBeenCalledWith(7);
            });
            expect(onGitCacheTtlUpdate).not.toHaveBeenCalled();
        } finally {
            instance.unmount();
            instance.cleanup();
            stdin.destroy();
            stdout.destroy();
            stderr.destroy();
        }
    });

    it('keeps the cancelled setting highlighted after Escape closes its prompt', async () => {
        const stdin = createMockStdin();
        const stdout = createMockStdout();
        const stderr = createMockStdout();
        const onUpdate = vi.fn();
        const onCustomCommandCacheTtlUpdate = vi.fn();
        const onBack = vi.fn();
        const instance = render(
            React.createElement(RefreshIntervalMenu, {
                currentInterval: 10,
                supportsRefreshInterval: true,
                gitCacheTtlSeconds: 5,
                customCommandCacheTtlSeconds: 7,
                terminalWidthCacheTtlSeconds: 9,
                onUpdate,
                onGitCacheTtlUpdate: vi.fn(),
                onCustomCommandCacheTtlUpdate,
                onTerminalWidthCacheTtlUpdate: vi.fn(),
                onBack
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

        try {
            await waitFor(() => {
                expect(stdout.getOutput()).toMatch(selected('Refresh Interval'));
            });
            await press(stdin, stdout, '\u001B[B', selected('Git Cache TTL'));
            await press(stdin, stdout, '\u001B[B', selected('Custom Command Cache TTL'));
            await press(stdin, stdout, '\r', 'Enter custom command cache TTL in seconds (0-60):');

            await press(stdin, stdout, '\u001B', selected('Custom Command Cache TTL'));
            expect(stdout.getOutput()).not.toMatch(selected('Refresh Interval'));

            await press(stdin, stdout, '\r', 'Enter custom command cache TTL in seconds (0-60):');
            expect(onUpdate).not.toHaveBeenCalled();
            expect(onCustomCommandCacheTtlUpdate).not.toHaveBeenCalled();
            expect(onBack).not.toHaveBeenCalled();
        } finally {
            instance.unmount();
            instance.cleanup();
            stdin.destroy();
            stdout.destroy();
            stderr.destroy();
        }
    });

    it('switches the block forecast mode in place', async () => {
        const stdin = createMockStdin();
        const stdout = createMockStdout();
        const stderr = createMockStdout();
        const onBlockForecastModeUpdate = vi.fn();
        const onBack = vi.fn();
        const Menu = () => {
            const [mode, setMode] = React.useState<BlockForecastMode>('standard');
            return React.createElement(RefreshIntervalMenu, {
                currentInterval: 10,
                supportsRefreshInterval: true,
                gitCacheTtlSeconds: 5,
                customCommandCacheTtlSeconds: 0,
                terminalWidthCacheTtlSeconds: 5,
                blockForecastMode: mode,
                onUpdate: vi.fn(),
                onGitCacheTtlUpdate: vi.fn(),
                onCustomCommandCacheTtlUpdate: vi.fn(),
                onTerminalWidthCacheTtlUpdate: vi.fn(),
                onBlockForecastModeUpdate: (next) => {
                    onBlockForecastModeUpdate(next);
                    setMode(next);
                },
                onBack
            });
        };
        const instance = render(React.createElement(Menu), {
            stdin,
            stdout,
            stderr,
            debug: true,
            exitOnCtrlC: false,
            patchConsole: false
        });

        try {
            await waitFor(() => {
                expect(stdout.getOutput()).toMatch(selected('Refresh Interval'));
            });
            for (const label of ['Git Cache TTL', 'Custom Command Cache TTL', 'Terminal Width Cache TTL', 'Block Forecast Mode']) {
                await press(stdin, stdout, '\u001B[B', selected(label));
            }
            await press(stdin, stdout, '\r', selected('Block Forecast Mode \\(Trapezoid 25-35m\\)'));
            await press(stdin, stdout, '\r', selected('Block Forecast Mode \\(Standard 30m\\)'));

            expect(onBlockForecastModeUpdate.mock.calls).toEqual([['trapezoid'], ['standard']]);
            expect(onBack).not.toHaveBeenCalled();
        } finally {
            instance.unmount();
            instance.cleanup();
            stdin.destroy();
            stdout.destroy();
            stderr.destroy();
        }
    });
});
