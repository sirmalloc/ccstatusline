import {
    Box,
    Text,
    useInput
} from 'ink';
import React, { useState } from 'react';

import type { BlockForecastMode } from '../../types/Settings';
import { shouldInsertInput } from '../../utils/input-guards';

import {
    List,
    type ListEntry
} from './List';

type TtlField = 'gitCacheTtl' | 'customCommandCacheTtl' | 'terminalWidthCacheTtl';
type ConfigureStatusLineValue = 'refreshInterval' | TtlField | 'blockForecastMode';

function getRefreshInputValue(interval: number | null): string {
    return interval === null ? '' : String(interval);
}

function getRefreshIntervalSublabel(interval: number | null, supported: boolean, installed: boolean): string {
    if (!supported) {
        return '(requires Claude Code >=2.1.97)';
    }

    if (!installed) {
        return '(install first)';
    }

    if (interval === null) {
        return '(not set)';
    }

    return `(${interval}s)`;
}

function getGitCacheTtlSublabel(ttlSeconds: number): string {
    return ttlSeconds === 0
        ? '(mtime only)'
        : `(${ttlSeconds}s)`;
}

function getCacheTtlSublabel(ttlSeconds: number): string {
    return ttlSeconds === 0
        ? '(disabled)'
        : `(${ttlSeconds}s)`;
}

function getBlockForecastModeSublabel(mode: BlockForecastMode): string {
    return mode === 'trapezoid'
        ? '(Trapezoid 25-35m)'
        : '(Standard 30m)';
}

// The refresh interval is part of Claude Code's statusLine setting, so it waits
// for an install; the cache TTLs and forecast mode are ccstatusline's own settings.
export function buildConfigureStatusLineItems(
    refreshInterval: number | null,
    supportsRefreshInterval: boolean,
    gitCacheTtlSeconds: number,
    customCommandCacheTtlSeconds: number,
    terminalWidthCacheTtlSeconds: number,
    isClaudeInstalled = true,
    blockForecastMode: BlockForecastMode = 'standard'
): ListEntry<ConfigureStatusLineValue>[] {
    return [
        {
            label: '🔄 Refresh Interval',
            sublabel: getRefreshIntervalSublabel(refreshInterval, supportsRefreshInterval, isClaudeInstalled),
            value: 'refreshInterval',
            disabled: !supportsRefreshInterval || !isClaudeInstalled,
            description: supportsRefreshInterval
                ? 'How often Claude Code refreshes the status line by re-running the command. Enter value in seconds (1-60), or leave empty to remove.'
                : 'This setting requires Claude Code version 2.1.97 or later. Please update Claude Code to use this feature.'
        },
        {
            label: '🧮 Git Cache TTL',
            sublabel: getGitCacheTtlSublabel(gitCacheTtlSeconds),
            value: 'gitCacheTtl',
            description: 'How long git widget subprocess output can be reused while .git/HEAD and .git/index are unchanged. Enter 0-60 seconds;\n0 disables age-based expiry, so cached output is reused until those git metadata mtimes change.'
        },
        {
            label: '🔧 Custom Command Cache TTL',
            sublabel: getCacheTtlSublabel(customCommandCacheTtlSeconds),
            value: 'customCommandCacheTtl',
            description: 'How long custom command output is reused before the command runs again. Enter 0-60 seconds;\n0 disables caching, so every status line render spawns the command.'
        },
        {
            label: '🖥️  Terminal Width Cache TTL',
            sublabel: getCacheTtlSublabel(terminalWidthCacheTtlSeconds),
            value: 'terminalWidthCacheTtl',
            description: 'How long a cached "no TTY detected" result is trusted before re-probing the terminal width. Enter 0-300 seconds;\n0 disables the cache (always re-probes). A detected width is never cached across renders, only this no-TTY result is.'
        },
        {
            label: '📈 Block Forecast Mode',
            sublabel: getBlockForecastModeSublabel(blockForecastMode),
            value: 'blockForecastMode',
            description: 'How Block Forecast and Block Limit Timer weight recent usage. Press Enter to switch;\nStandard counts the last 30 minutes evenly. Trapezoid counts the last 25 in full and fades older usage out by 35, so a burst doesn\'t drop out all at once.'
        }
    ];
}

export function validateRefreshIntervalInput(value: string): string | null {
    if (value === '') {
        return null;
    }

    const parsed = Number.parseInt(value, 10);

    if (Number.isNaN(parsed)) {
        return 'Please enter a valid number';
    }

    if (parsed < 1) {
        return `Minimum interval is 1s (you entered ${parsed}s)`;
    }

    if (parsed > 60) {
        return `Maximum interval is 60s (you entered ${parsed}s)`;
    }

    return null;
}

function validateTtlInput(value: string, label: string, maximum = 60): string | null {
    const parsed = Number.parseInt(value, 10);

    if (value === '' || Number.isNaN(parsed)) {
        return 'Please enter a valid number';
    }

    if (parsed < 0) {
        return `Minimum ${label} is 0s (you entered ${parsed}s)`;
    }

    if (parsed > maximum) {
        return `Maximum ${label} is ${maximum}s (you entered ${parsed}s)`;
    }

    return null;
}

export function validateGitCacheTtlInput(value: string): string | null {
    return validateTtlInput(value, 'Git cache TTL');
}

export function validateCustomCommandCacheTtlInput(value: string): string | null {
    return validateTtlInput(value, 'custom command cache TTL');
}

export function validateTerminalWidthCacheTtlInput(value: string): string | null {
    return validateTtlInput(value, 'Terminal Width cache TTL', 300);
}

interface TtlFieldConfig {
    currentValue: number;
    maxInputLength: number;
    prompt: string;
    helperText: string;
    hint: string;
    validate: (value: string) => string | null;
    onSave: (ttlSeconds: number) => void;
}

export interface RefreshIntervalMenuProps {
    currentInterval: number | null;
    supportsRefreshInterval: boolean;
    // Whether Claude Code's status line is ccstatusline's own install, which
    // the refresh interval needs
    isClaudeInstalled?: boolean;
    gitCacheTtlSeconds: number;
    customCommandCacheTtlSeconds: number;
    terminalWidthCacheTtlSeconds: number;
    blockForecastMode?: BlockForecastMode;
    onUpdate: (interval: number | null) => void;
    onGitCacheTtlUpdate: (ttlSeconds: number) => void;
    onCustomCommandCacheTtlUpdate: (ttlSeconds: number) => void;
    onTerminalWidthCacheTtlUpdate: (ttlSeconds: number) => void;
    onBlockForecastModeUpdate?: (mode: BlockForecastMode) => void;
    onBack: () => void;
}

export const RefreshIntervalMenu: React.FC<RefreshIntervalMenuProps> = ({
    currentInterval,
    supportsRefreshInterval,
    isClaudeInstalled = true,
    gitCacheTtlSeconds,
    customCommandCacheTtlSeconds,
    terminalWidthCacheTtlSeconds,
    blockForecastMode = 'standard',
    onUpdate,
    onGitCacheTtlUpdate,
    onCustomCommandCacheTtlUpdate,
    onTerminalWidthCacheTtlUpdate,
    onBlockForecastModeUpdate,
    onBack
}) => {
    const [editingRefreshInterval, setEditingRefreshInterval] = useState(false);
    const [editingTtlField, setEditingTtlField] = useState<TtlField | null>(null);
    const [refreshInput, setRefreshInput] = useState(() => getRefreshInputValue(currentInterval));
    const [ttlInput, setTtlInput] = useState(() => String(gitCacheTtlSeconds));
    const [validationError, setValidationError] = useState<string | null>(null);
    // A prompt unmounts the List, so it comes back on the row that opened it
    const [selectedItem, setSelectedItem] = useState(0);

    const ttlFields: Record<TtlField, TtlFieldConfig> = {
        gitCacheTtl: {
            currentValue: gitCacheTtlSeconds,
            maxInputLength: 2,
            prompt: 'Enter Git cache TTL in seconds (0-60):',
            helperText: 'This affects how quickly git widgets notice unstaged and untracked working-tree changes.',
            hint: '0 disables age-based expiry; cache validity uses .git/HEAD and .git/index mtimes only.',
            validate: validateGitCacheTtlInput,
            onSave: onGitCacheTtlUpdate
        },
        customCommandCacheTtl: {
            currentValue: customCommandCacheTtlSeconds,
            maxInputLength: 2,
            prompt: 'Enter custom command cache TTL in seconds (0-60):',
            helperText: 'This affects how quickly custom command widgets show new output, and how often they spawn a shell.',
            hint: '0 disables caching; every status line render spawns the command again.',
            validate: validateCustomCommandCacheTtlInput,
            onSave: onCustomCommandCacheTtlUpdate
        },
        terminalWidthCacheTtl: {
            currentValue: terminalWidthCacheTtlSeconds,
            maxInputLength: 3,
            prompt: 'Enter Terminal Width cache TTL in seconds (0-300):',
            helperText: 'Controls how long a "no TTY detected" result is cached. A detected width is always re-probed on the next render so resizes take effect immediately.',
            hint: '0 disables the cache (always re-probes).',
            validate: validateTerminalWidthCacheTtlInput,
            onSave: onTerminalWidthCacheTtlUpdate
        }
    };

    useInput((input, key) => {
        if (editingRefreshInterval) {
            if (key.return) {
                if (refreshInput === '') {
                    onUpdate(null);
                    setEditingRefreshInterval(false);
                    setValidationError(null);
                    return;
                }

                const error = validateRefreshIntervalInput(refreshInput);

                if (error) {
                    setValidationError(error);
                } else {
                    const value = Number.parseInt(refreshInput, 10);
                    onUpdate(value);
                    setEditingRefreshInterval(false);
                    setValidationError(null);
                }
            } else if (key.escape) {
                setRefreshInput(getRefreshInputValue(currentInterval));
                setEditingRefreshInterval(false);
                setValidationError(null);
            } else if (key.backspace) {
                setRefreshInput(refreshInput.slice(0, -1));
                setValidationError(null);
            } else if (key.delete) {
                // No cursor position in simple input
            } else if (shouldInsertInput(input, key) && /\d/.test(input)) {
                const newValue = refreshInput + input;
                if (newValue.length <= 2) {
                    setRefreshInput(newValue);
                    setValidationError(null);
                }
            }
            return;
        }

        if (editingTtlField) {
            const field = ttlFields[editingTtlField];

            if (key.return) {
                const error = field.validate(ttlInput);

                if (error) {
                    setValidationError(error);
                } else {
                    const value = Number.parseInt(ttlInput, 10);
                    field.onSave(value);
                    setEditingTtlField(null);
                    setValidationError(null);
                }
            } else if (key.escape) {
                setTtlInput(String(field.currentValue));
                setEditingTtlField(null);
                setValidationError(null);
            } else if (key.backspace) {
                setTtlInput(ttlInput.slice(0, -1));
                setValidationError(null);
            } else if (key.delete) {
                // No cursor position in simple input
            } else if (shouldInsertInput(input, key) && /\d/.test(input)) {
                const newValue = ttlInput + input;
                if (newValue.length <= field.maxInputLength) {
                    setTtlInput(newValue);
                    setValidationError(null);
                }
            }
            return;
        }

        if (key.escape) {
            onBack();
        }
    });

    return (
        <Box flexDirection='column'>
            <Text bold>Configure Status Line</Text>
            <Text color='white'>Configure Claude Code status line settings</Text>

            {editingRefreshInterval ? (
                <Box marginTop={1} flexDirection='column'>
                    <Text>
                        Enter refresh interval in seconds (1-60):
                        {' '}
                        {refreshInput}
                        {refreshInput.length > 0 ? 's' : ''}
                    </Text>
                    {validationError ? (
                        <Text color='red'>{validationError}</Text>
                    ) : (
                        <Text dimColor>Press Enter to confirm, ESC to cancel. Leave empty to remove.</Text>
                    )}
                </Box>
            ) : editingTtlField ? (
                <Box marginTop={1} flexDirection='column'>
                    <Text>
                        {ttlFields[editingTtlField].prompt}
                        {' '}
                        {ttlInput}
                        {ttlInput.length > 0 ? 's' : ''}
                    </Text>
                    <Text> </Text>
                    <Text dimColor wrap='wrap'>
                        {ttlFields[editingTtlField].helperText}
                    </Text>
                    {validationError ? (
                        <Text color='red'>{validationError}</Text>
                    ) : (
                        <Text dimColor>
                            {ttlFields[editingTtlField].hint}
                        </Text>
                    )}
                    <Text dimColor>Press Enter to confirm, ESC to cancel.</Text>
                </Box>
            ) : (
                <List
                    marginTop={1}
                    items={buildConfigureStatusLineItems(
                        currentInterval,
                        supportsRefreshInterval,
                        gitCacheTtlSeconds,
                        customCommandCacheTtlSeconds,
                        terminalWidthCacheTtlSeconds,
                        isClaudeInstalled,
                        blockForecastMode
                    )}
                    onSelect={(value) => {
                        if (value === 'back') {
                            onBack();
                            return;
                        }

                        if (value === 'refreshInterval') {
                            setRefreshInput(getRefreshInputValue(currentInterval));
                            setEditingRefreshInterval(true);
                            return;
                        }

                        if (value === 'blockForecastMode') {
                            onBlockForecastModeUpdate?.(blockForecastMode === 'standard' ? 'trapezoid' : 'standard');
                            return;
                        }

                        setTtlInput(String(ttlFields[value].currentValue));
                        setEditingTtlField(value);
                    }}
                    onSelectionChange={(_, index) => {
                        setSelectedItem(index);
                    }}
                    initialSelection={selectedItem}
                    showBackButton={true}
                />
            )}
        </Box>
    );
};
