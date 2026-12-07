import {
    Box,
    Text,
    useInput
} from 'ink';
import React, { useState } from 'react';

import type { RenderContext } from '../types/RenderContext';
import type { Settings } from '../types/Settings';
import type {
    CustomKeybind,
    Widget,
    WidgetEditorDisplay,
    WidgetEditorProps,
    WidgetItem
} from '../types/Widget';
import {
    getVisibleText,
    stripSgrCodes
} from '../utils/ansi';
import { runCustomCommand } from '../utils/custom-command';
import { shouldInsertInput } from '../utils/input-guards';

import { BlinkingCursor } from './shared/BlinkingCursor';
import { applyMaxWidth } from './shared/max-width';
import { getAdjacentBoundaries } from './shared/text-cursor';

const MAX_WIDGET_TTL_MS = 60_000;

export class CustomCommandWidget implements Widget {
    getDefaultColor(): string { return 'white'; }
    getDescription(): string { return 'Executes a custom shell command and displays output'; }
    getDisplayName(): string { return 'Custom Command'; }
    getCategory(): string { return 'Custom'; }

    getEditorDisplay(item: WidgetItem): WidgetEditorDisplay {
        const cmd = item.commandPath ?? 'No command';
        const truncatedCmd = cmd.length > 20 ? `${cmd.substring(0, 17)}...` : cmd;
        const modifiers: string[] = [];
        if (item.maxWidth) {
            modifiers.push(`max:${item.maxWidth}`);
        }
        if (item.timeout && item.timeout !== 1000) {
            modifiers.push(`timeout:${item.timeout}ms`);
        }
        if (typeof item.ttlMs === 'number') {
            modifiers.push(`ttl:${item.ttlMs}ms`);
        }
        if (item.preserveColors) {
            modifiers.push('preserve');
        }

        return {
            displayText: `${this.getDisplayName()} (${truncatedCmd})`,
            modifierText: modifiers.length > 0 ? `(${modifiers.join(', ')})` : undefined
        };
    }

    handleEditorAction(action: string, item: WidgetItem): WidgetItem | null {
        if (action === 'toggle-preserve') {
            return { ...item, preserveColors: !item.preserveColors };
        }
        return null;
    }

    render(item: WidgetItem, context: RenderContext, settings: Settings): string | null {
        if (context.isPreview) {
            return item.commandPath ? `[cmd: ${item.commandPath.substring(0, 20)}${item.commandPath.length > 20 ? '...' : ''}]` : '[No command]';
        } else if (item.commandPath && context.data) {
            const payload = context.rawData ?? context.data;
            const jsonInput = JSON.stringify(
                typeof context.terminalWidth === 'number'
                    ? { ...payload, terminal_width: context.terminalWidth }
                    : payload
            );
            const widgetTtlMs = item.ttlMs;
            const ttlSeconds = typeof widgetTtlMs === 'number' && Number.isFinite(widgetTtlMs)
                ? Math.min(MAX_WIDGET_TTL_MS, Math.max(0, widgetTtlMs)) / 1000
                : context.customCommandCacheTtlSeconds;
            const result = runCustomCommand({
                command: item.commandPath,
                input: jsonInput,
                timeoutMs: item.timeout ?? 1000,
                ttlSeconds,
                sessionId: context.data.session_id,
                terminalWidth: context.terminalWidth
            });

            if (result.status === 'failed') {
                return result.marker;
            }

            let output = result.stdout;

            if (!item.preserveColors) {
                output = getVisibleText(output);
            }

            // Output with no visible text, such as color codes around an empty
            // value, renders empty whether or not its colors are preserved
            if (!getVisibleText(output)) {
                return null;
            }

            // Truncate by display columns, skipping escape sequences and never
            // splitting a grapheme. A cut can drop the command's own trailing
            // reset, so close any SGR styling it left open; otherwise the
            // colour bleeds into the separators and widgets that follow.
            const truncated = applyMaxWidth(output, item.maxWidth);
            if (truncated !== output && stripSgrCodes(truncated) !== truncated) {
                output = `${truncated}\x1b[0m`;
            } else {
                output = truncated;
            }

            return output || null;
        }
        return null;
    }

    getCustomKeybinds(): CustomKeybind[] {
        return [
            { key: 'e', label: '(e)dit cmd', action: 'edit-command' },
            { key: 'w', label: '(w)idth', action: 'edit-width' },
            { key: 't', label: '(t)imeout', action: 'edit-timeout' },
            { key: 'y', label: '(y) cache TTL', action: 'edit-ttl' },
            { key: 'p', label: '(p)reserve colors', action: 'toggle-preserve' }
        ];
    }

    renderEditor(props: WidgetEditorProps): React.ReactElement {
        return <CustomCommandEditor {...props} />;
    }

    preservesRenderedColors(item: WidgetItem): boolean {
        return item.preserveColors === true;
    }

    supportsRawValue(): boolean { return false; }
    supportsColors(item: WidgetItem): boolean {
        return !item.preserveColors;
    }
}

interface EditorMode { type: 'command' | 'width' | 'timeout' | 'ttl' | null }

const CustomCommandEditor: React.FC<WidgetEditorProps> = ({ widget, onComplete, onCancel, action }) => {
    const getMode = (): EditorMode['type'] => {
        switch (action) {
            case 'edit-command': return 'command';
            case 'edit-width': return 'width';
            case 'edit-timeout': return 'timeout';
            case 'edit-ttl': return 'ttl';
            default: return 'command';
        }
    };
    const mode = getMode();
    const [commandInput, setCommandInput] = useState(widget.commandPath ?? '');
    const [commandCursorPos, setCommandCursorPos] = useState(commandInput.length);
    const [widthInput, setWidthInput] = useState(widget.maxWidth?.toString() ?? '');
    const [timeoutInput, setTimeoutInput] = useState(widget.timeout?.toString() ?? '1000');
    const [ttlInput, setTtlInput] = useState(widget.ttlMs?.toString() ?? '');
    const { previous, next } = getAdjacentBoundaries(commandInput, commandCursorPos);
    // The grapheme under the cursor ends here, so an emoji is drawn whole
    const cursorEnd = next ?? commandInput.length;

    useInput((input, key) => {
        if (mode === 'command') {
            if (key.return) {
                onComplete({ ...widget, commandPath: commandInput });
            } else if (key.escape) {
                onCancel();
            } else if (key.leftArrow) {
                setCommandCursorPos(previous ?? commandCursorPos);
            } else if (key.rightArrow) {
                setCommandCursorPos(next ?? commandCursorPos);
            } else if (key.backspace) {
                if (previous !== undefined) {
                    setCommandInput(commandInput.slice(0, previous) + commandInput.slice(commandCursorPos));
                    setCommandCursorPos(previous);
                }
            } else if (key.delete) {
                if (next !== undefined) {
                    setCommandInput(commandInput.slice(0, commandCursorPos) + commandInput.slice(next));
                }
            } else if (shouldInsertInput(input, key)) {
                setCommandInput(commandInput.slice(0, commandCursorPos) + input + commandInput.slice(commandCursorPos));
                setCommandCursorPos(commandCursorPos + input.length);
            }
        } else if (mode === 'width') {
            if (key.return) {
                const width = Number.parseInt(widthInput, 10);
                if (!Number.isNaN(width) && width > 0) {
                    onComplete({ ...widget, maxWidth: width });
                } else {
                    const { maxWidth, ...rest } = widget;
                    onComplete(rest);
                }
            } else if (key.escape) {
                onCancel();
            } else if (key.backspace) {
                setWidthInput(widthInput.slice(0, -1));
            } else if (shouldInsertInput(input, key) && /\d/.test(input)) {
                setWidthInput(widthInput + input);
            }
        } else if (mode === 'timeout') {
            if (key.return) {
                const timeout = Number.parseInt(timeoutInput, 10);
                if (!Number.isNaN(timeout) && timeout > 0) {
                    onComplete({ ...widget, timeout });
                } else {
                    const { timeout, ...rest } = widget;
                    onComplete(rest);
                }
            } else if (key.escape) {
                onCancel();
            } else if (key.backspace) {
                setTimeoutInput(timeoutInput.slice(0, -1));
            } else if (shouldInsertInput(input, key) && /\d/.test(input)) {
                setTimeoutInput(timeoutInput + input);
            }
        } else if (mode === 'ttl') {
            if (key.return) {
                const ttlMs = Number.parseInt(ttlInput, 10);
                if (!Number.isNaN(ttlMs) && ttlMs > 0) {
                    onComplete({ ...widget, ttlMs: Math.min(ttlMs, MAX_WIDGET_TTL_MS) });
                } else if (!Number.isNaN(ttlMs) && ttlMs === 0) {
                    onComplete({ ...widget, ttlMs: 0 });
                } else {
                    const { ttlMs: _unused, ...rest } = widget;
                    onComplete(rest);
                }
            } else if (key.escape) {
                onCancel();
            } else if (key.backspace) {
                setTtlInput(ttlInput.slice(0, -1));
            } else if (shouldInsertInput(input, key) && /\d/.test(input)) {
                setTtlInput(ttlInput + input);
            }
        }
    });

    if (mode === 'command') {
        return (
            <Box flexDirection='column'>
                <Text>
                    Enter command path:
                    {' '}
                    {commandInput.slice(0, commandCursorPos)}
                    <BlinkingCursor>{commandInput.slice(commandCursorPos, cursorEnd) || ' '}</BlinkingCursor>
                    {commandInput.slice(cursorEnd)}
                </Text>
                <Text dimColor>←→ move cursor, Enter save, ESC cancel</Text>
            </Box>
        );
    } else if (mode === 'width') {
        return (
            <Box flexDirection='column'>
                <Box>
                    <Text>Enter max width (blank for no limit): </Text>
                    <Text>{widthInput}</Text>
                    <BlinkingCursor>{' '}</BlinkingCursor>
                </Box>
                <Text dimColor>Press Enter to save, ESC to cancel</Text>
            </Box>
        );
    } else if (mode === 'timeout') {
        return (
            <Box flexDirection='column'>
                <Box>
                    <Text>Enter timeout in milliseconds (default 1000): </Text>
                    <Text>{timeoutInput}</Text>
                    <BlinkingCursor>{' '}</BlinkingCursor>
                </Box>
                <Text dimColor>Press Enter to save, ESC to cancel</Text>
            </Box>
        );
    } else if (mode === 'ttl') {
        return (
            <Box flexDirection='column'>
                <Box>
                    <Text>Enter cache TTL in milliseconds (blank uses global, 0 disables, max 60000): </Text>
                    <Text>{ttlInput}</Text>
                    <BlinkingCursor>{' '}</BlinkingCursor>
                </Box>
                <Text dimColor>Press Enter to save, ESC to cancel</Text>
            </Box>
        );
    }

    return <Text>Unknown editor mode</Text>;
};
