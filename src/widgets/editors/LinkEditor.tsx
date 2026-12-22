import {
    Box,
    Text,
    useInput
} from 'ink';
import React, { useState } from 'react';

import type { WidgetEditorProps } from '../../types/Widget';
import { shouldInsertInput } from '../../utils/input-guards';
import {
    buildLinkMetadata,
    isValidHttpUrl,
    toLinkEditorMetadata
} from '../Link';
import { BlinkingCursor } from '../shared/BlinkingCursor';
import { getAdjacentBoundaries } from '../shared/text-cursor';

type LinkEditorMode = 'url' | 'text';

function getEditorMode(action?: string): LinkEditorMode {
    if (action === 'edit-url') {
        return 'url';
    }
    return 'text';
}

export const LinkEditor: React.FC<WidgetEditorProps> = ({ widget, onComplete, onCancel, action }) => {
    const initial = toLinkEditorMetadata(widget);
    const mode = getEditorMode(action);

    const [urlInput, setUrlInput] = useState(initial.url);
    const [urlCursorPos, setUrlCursorPos] = useState(initial.url.length);
    const [textInput, setTextInput] = useState(initial.text);
    const [textCursorPos, setTextCursorPos] = useState(initial.text.length);

    const isUrlMode = mode === 'url';
    const activeValue = isUrlMode ? urlInput : textInput;
    const activeCursor = isUrlMode ? urlCursorPos : textCursorPos;
    const { previous, next } = getAdjacentBoundaries(activeValue, activeCursor);
    // The grapheme under the cursor ends here, so an emoji is drawn whole
    const cursorEnd = next ?? activeValue.length;

    const updateActiveValue = (value: string, cursor: number) => {
        if (isUrlMode) {
            setUrlInput(value);
            setUrlCursorPos(cursor);
        } else {
            setTextInput(value);
            setTextCursorPos(cursor);
        }
    };

    useInput((input, key) => {
        if (key.return) {
            onComplete(buildLinkMetadata(widget, urlInput, textInput));
        } else if (key.escape) {
            onCancel();
        } else if (key.leftArrow) {
            updateActiveValue(activeValue, previous ?? activeCursor);
        } else if (key.rightArrow) {
            updateActiveValue(activeValue, next ?? activeCursor);
        } else if (key.backspace) {
            if (previous !== undefined) {
                const value = activeValue.slice(0, previous) + activeValue.slice(activeCursor);
                updateActiveValue(value, previous);
            }
        } else if (key.delete) {
            if (next !== undefined) {
                const value = activeValue.slice(0, activeCursor) + activeValue.slice(next);
                updateActiveValue(value, activeCursor);
            }
        } else if (shouldInsertInput(input, key)) {
            const value = activeValue.slice(0, activeCursor) + input + activeValue.slice(activeCursor);
            updateActiveValue(value, activeCursor + input.length);
        }
    });

    const showInvalidUrlWarning = isUrlMode && urlInput.trim().length > 0 && !isValidHttpUrl(urlInput.trim());
    const prompt = isUrlMode ? 'Enter URL (http/https): ' : 'Enter link text (blank uses URL): ';

    return (
        <Box flexDirection='column'>
            <Text>
                {prompt}
                {activeValue.slice(0, activeCursor)}
                <BlinkingCursor>{activeValue.slice(activeCursor, cursorEnd) || ' '}</BlinkingCursor>
                {activeValue.slice(cursorEnd)}
            </Text>
            {isUrlMode ? (
                <Text dimColor>
                    Current text:
                    {' '}
                    {textInput.trim() || '(uses URL)'}
                </Text>
            ) : (
                <Text dimColor>
                    Current URL:
                    {' '}
                    {urlInput.trim() || '(none)'}
                </Text>
            )}
            {showInvalidUrlWarning && (
                <Text color='yellow'>URL must begin with http:// or https://</Text>
            )}
            <Text dimColor>←→ move cursor, Enter save, ESC cancel</Text>
        </Box>
    );
};
