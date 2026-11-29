import {
    Box,
    Text,
    useInput
} from 'ink';
import React, { useState } from 'react';

import { getColorLevelString } from '../../types/ColorLevel';
import {
    NUMBER_KINDS,
    type GlobalNumberFormat,
    type NumberFormat,
    type NumberKind
} from '../../types/NumberFormat';
import {
    DefaultPaddingSideSchema,
    type Settings
} from '../../types/Settings';
import {
    COLOR_MAP,
    applyColors,
    getChalkColor,
    getColorDisplayName
} from '../../utils/colors';
import { GRADIENT_PRESET_NAMES } from '../../utils/gradient';
import {
    getPlainInput,
    shouldInsertInput
} from '../../utils/input-guards';
import { getNextNumberStyle } from '../../utils/number-format';

import { ConfirmDialog } from './ConfirmDialog';

const NUMBER_FORMAT_KIND_WIDTH = Math.max(...NUMBER_KINDS.map(kind => kind.length));

// Cycle a number kind's global style: default (precise) -> compact -> whole -> default.
// A global style forces that kind across all widgets (see resolveNumberFormat).
function cycleGlobalNumberStyle(settings: Settings, kind: NumberKind): Settings {
    const current = settings.numberFormat?.[kind]?.style;
    const nextStyle = getNextNumberStyle(current);

    const kindFormat: NumberFormat = { ...settings.numberFormat?.[kind] };
    if (nextStyle === undefined) {
        delete kindFormat.style;
    } else {
        kindFormat.style = nextStyle;
    }

    const { [kind]: removedKind, ...restGlobal } = settings.numberFormat ?? {};
    const nextGlobal: GlobalNumberFormat = Object.keys(kindFormat).length > 0
        ? { ...restGlobal, [kind]: kindFormat }
        : restGlobal;

    return {
        ...settings,
        numberFormat: Object.keys(nextGlobal).length > 0 ? nextGlobal : undefined
    };
}

export interface GlobalOverridesMenuProps {
    settings: Settings;
    onUpdate: (settings: Settings) => void;
    onBack: () => void;
}

export const GlobalOverridesMenu: React.FC<GlobalOverridesMenuProps> = ({ settings, onUpdate, onBack }) => {
    const [editingPadding, setEditingPadding] = useState(false);
    const [editingSeparator, setEditingSeparator] = useState(false);
    const [confirmingSeparator, setConfirmingSeparator] = useState(false);
    const [paddingInput, setPaddingInput] = useState(settings.defaultPadding ?? '');
    const [separatorInput, setSeparatorInput] = useState(settings.defaultSeparator ?? '');
    const [inheritColors, setInheritColors] = useState(settings.inheritSeparatorColors);
    const [globalBold, setGlobalBold] = useState(settings.globalBold);
    const [minimalistMode, setMinimalistMode] = useState(settings.minimalistMode);
    const [compactLabels, setCompactLabels] = useState(settings.compactLabels);
    const [numberFormatMode, setNumberFormatMode] = useState(false);
    const [numberFormatKindIndex, setNumberFormatKindIndex] = useState(0);
    const [gradientMode, setGradientMode] = useState(false);
    const [gradientIndex, setGradientIndex] = useState(0);
    const [gradientCustomStep, setGradientCustomStep] = useState<'start' | 'end' | null>(null);
    const [gradientStartHex, setGradientStartHex] = useState('');
    const [gradientHexInput, setGradientHexInput] = useState('');
    const isPowerlineEnabled = settings.powerline.enabled;

    // Check if there are any manual separators in the current configuration
    const hasManualSeparators = settings.lines.some(line => line.some(item => item.type === 'separator')
    );

    // Get colors from COLOR_MAP
    const bgColors = ['none', ...COLOR_MAP.filter(c => c.isBackground).map(c => c.name)];
    const fgColors = ['none', ...COLOR_MAP.filter(c => !c.isBackground).map(c => c.name)];

    const currentBgIndex = bgColors.indexOf(settings.overrideBackgroundColor ?? 'none');
    const currentFgIndex = fgColors.indexOf(settings.overrideForegroundColor ?? 'none');

    useInput((input, key) => {
        const shortcut = getPlainInput(input, key);
        if (editingPadding) {
            if (key.return) {
                const updatedSettings = {
                    ...settings,
                    defaultPadding: paddingInput
                };
                onUpdate(updatedSettings);
                setEditingPadding(false);
            } else if (key.escape) {
                setPaddingInput(settings.defaultPadding ?? '');
                setEditingPadding(false);
            } else if (key.backspace) {
                setPaddingInput(paddingInput.slice(0, -1));
            } else if (key.delete) {
                // For simple text inputs without cursor, forward delete does nothing
            } else if (shouldInsertInput(input, key)) {
                setPaddingInput(paddingInput + input);
            }
        } else if (editingSeparator) {
            if (key.return) {
                // Only show confirmation if setting a non-empty separator AND there are manual separators
                if (separatorInput && hasManualSeparators) {
                    setEditingSeparator(false);
                    setConfirmingSeparator(true);
                } else {
                    // Apply directly without confirmation
                    const updatedSettings = {
                        ...settings,
                        defaultSeparator: separatorInput || undefined,
                        // Only remove manual separators if we're setting a non-empty default
                        lines: separatorInput
                            ? settings.lines.map(line => line.filter(item => item.type !== 'separator'))
                            : settings.lines
                    };
                    onUpdate(updatedSettings);
                    setEditingSeparator(false);
                }
            } else if (key.escape) {
                setSeparatorInput(settings.defaultSeparator ?? '');
                setEditingSeparator(false);
            } else if (key.backspace) {
                setSeparatorInput(separatorInput.slice(0, -1));
            } else if (key.delete) {
                // For simple text inputs without cursor, forward delete does nothing
            } else if (shouldInsertInput(input, key)) {
                setSeparatorInput(separatorInput + input);
            }
        } else if (confirmingSeparator) {
            // Skip input handling when confirmation is active - let ConfirmDialog handle it
            return;
        } else if (gradientMode) {
            const exitGradient = () => {
                setGradientMode(false);
                setGradientCustomStep(null);
                setGradientStartHex('');
                setGradientHexInput('');
            };

            const applyGradientValue = (value: string) => {
                onUpdate({
                    ...settings,
                    overrideForegroundColor: value
                });
                exitGradient();
            };

            if (gradientCustomStep) {
                if (key.escape) {
                    setGradientCustomStep(null);
                    setGradientHexInput('');
                } else if (key.return) {
                    if (gradientHexInput.length === 6) {
                        if (gradientCustomStep === 'start') {
                            setGradientStartHex(gradientHexInput);
                            setGradientHexInput('');
                            setGradientCustomStep('end');
                        } else {
                            applyGradientValue(`gradient:${gradientStartHex}-${gradientHexInput}`);
                        }
                    }
                } else if (key.backspace || key.delete) {
                    setGradientHexInput(gradientHexInput.slice(0, -1));
                } else if (shouldInsertInput(input, key) && gradientHexInput.length < 6) {
                    const upperInput = input.toUpperCase();
                    if (/^[0-9A-F]$/.test(upperInput)) {
                        setGradientHexInput(gradientHexInput + upperInput);
                    }
                }
                return;
            }

            const total = GRADIENT_PRESET_NAMES.length + 1;
            if (key.escape) {
                exitGradient();
            } else if (key.upArrow) {
                setGradientIndex((gradientIndex - 1 + total) % total);
            } else if (key.downArrow) {
                setGradientIndex((gradientIndex + 1) % total);
            } else if (key.return) {
                if (gradientIndex < GRADIENT_PRESET_NAMES.length) {
                    applyGradientValue(`gradient:${GRADIENT_PRESET_NAMES[gradientIndex]}`);
                } else {
                    setGradientStartHex('');
                    setGradientHexInput('');
                    setGradientCustomStep('start');
                }
            }
        } else if (numberFormatMode) {
            if (key.escape) {
                setNumberFormatMode(false);
            } else if (key.upArrow) {
                setNumberFormatKindIndex((numberFormatKindIndex - 1 + NUMBER_KINDS.length) % NUMBER_KINDS.length);
            } else if (key.downArrow) {
                setNumberFormatKindIndex((numberFormatKindIndex + 1) % NUMBER_KINDS.length);
            } else if (key.leftArrow || key.rightArrow) {
                const kind = NUMBER_KINDS[numberFormatKindIndex];
                if (kind) {
                    onUpdate(cycleGlobalNumberStyle(settings, kind));
                }
            }
        } else {
            if (key.escape) {
                onBack();
            } else if (shortcut === 'p' || shortcut === 'P') {
                setEditingPadding(true);
            } else if ((shortcut === 's' || shortcut === 'S') && !isPowerlineEnabled) {
                setEditingSeparator(true);
            } else if ((shortcut === 'i' || shortcut === 'I') && !isPowerlineEnabled) {
                const newInheritColors = !inheritColors;
                setInheritColors(newInheritColors);
                const updatedSettings = {
                    ...settings,
                    inheritSeparatorColors: newInheritColors
                };
                onUpdate(updatedSettings);
            } else if ((shortcut === 'b' || shortcut === 'B') && !isPowerlineEnabled) {
                // Cycle through background colors
                const nextIndex = (currentBgIndex + 1) % bgColors.length;
                const nextBgColor = bgColors[nextIndex];
                const updatedSettings = {
                    ...settings,
                    overrideBackgroundColor: nextBgColor === 'none' ? undefined : nextBgColor
                };
                onUpdate(updatedSettings);
            } else if ((shortcut === 'c' || shortcut === 'C') && !isPowerlineEnabled) {
                // Clear override background color
                const updatedSettings = {
                    ...settings,
                    overrideBackgroundColor: undefined
                };
                onUpdate(updatedSettings);
            } else if (shortcut === 'o' || shortcut === 'O') {
                // Toggle global bold
                const newGlobalBold = !globalBold;
                setGlobalBold(newGlobalBold);
                const updatedSettings = {
                    ...settings,
                    globalBold: newGlobalBold
                };
                onUpdate(updatedSettings);
            } else if (shortcut === 'm' || shortcut === 'M') {
                // Toggle minimalist mode
                const newMinimalistMode = !minimalistMode;
                setMinimalistMode(newMinimalistMode);
                const updatedSettings = {
                    ...settings,
                    minimalistMode: newMinimalistMode
                };
                onUpdate(updatedSettings);
            } else if (shortcut === 'j' || shortcut === 'J') {
                // Toggle compact label presets for labeled widgets
                const newCompactLabels = !compactLabels;
                setCompactLabels(newCompactLabels);
                const updatedSettings = {
                    ...settings,
                    compactLabels: newCompactLabels
                };
                onUpdate(updatedSettings);
            } else if (shortcut === 'n' || shortcut === 'N') {
                setNumberFormatMode(true);
                setNumberFormatKindIndex(0);
            } else if (shortcut === 'f' || shortcut === 'F') {
                // Cycle through foreground colors
                const nextIndex = (currentFgIndex + 1) % fgColors.length;
                const nextFgColor = fgColors[nextIndex];
                const updatedSettings = {
                    ...settings,
                    overrideForegroundColor: nextFgColor === 'none' ? undefined : nextFgColor
                };
                onUpdate(updatedSettings);
            } else if (shortcut === 'g' || shortcut === 'G') {
                // Enter gradient selection mode
                setGradientMode(true);
                setGradientIndex(0);
                setGradientCustomStep(null);
                setGradientStartHex('');
                setGradientHexInput('');
            } else if (shortcut === 'x' || shortcut === 'X') {
                // Clear override foreground color
                const updatedSettings = {
                    ...settings,
                    overrideForegroundColor: undefined
                };
                onUpdate(updatedSettings);
            } else if (shortcut === 'd' || shortcut === 'D') {
                // Cycle through padding sides: both -> left -> right -> both
                const paddingSides = DefaultPaddingSideSchema.options;
                const currentIndex = paddingSides.indexOf(settings.defaultPaddingSide);
                const nextSide = paddingSides[(currentIndex + 1) % paddingSides.length] ?? 'both';
                const updatedSettings = {
                    ...settings,
                    defaultPaddingSide: nextSide
                };
                onUpdate(updatedSettings);
            }
        }
    });

    if (numberFormatMode) {
        return (
            <Box flexDirection='column'>
                <Text bold>Global Number Formatting</Text>
                <Box marginTop={1}>
                    <Text dimColor>↑↓ to select a number type, ←→ to cycle its style, ESC to go back</Text>
                </Box>
                <Box marginTop={1} flexDirection='column'>
                    {NUMBER_KINDS.map((kind, idx) => {
                        const style = settings.numberFormat?.[kind]?.style ?? 'precise (default)';
                        return (
                            <Text key={kind} color={idx === numberFormatKindIndex ? 'cyan' : undefined}>
                                {idx === numberFormatKindIndex ? '▶ ' : '  '}
                                {kind.padStart(NUMBER_FORMAT_KIND_WIDTH)}
                                {': '}
                                {style}
                            </Text>
                        );
                    })}
                </Box>
                <Box marginTop={1} flexDirection='column'>
                    <Text dimColor>precise = keep trailing zeros (1.0M), compact = trim them (1M / 1.1M), whole = no decimals (1M).</Text>
                    <Text dimColor>A global style forces that type across every widget. Decimal places are set per-widget or in settings.json.</Text>
                </Box>
            </Box>
        );
    }

    if (gradientMode) {
        const level = getColorLevelString(settings.colorLevel);

        if (gradientCustomStep) {
            return (
                <Box flexDirection='column'>
                    <Text bold>Custom Gradient - Override FG Color</Text>
                    <Box marginTop={1} flexDirection='column'>
                        <Text>{gradientCustomStep === 'start' ? 'Enter START hex color (without #):' : 'Enter END hex color (without #):'}</Text>
                        {gradientCustomStep === 'end' && (
                            <Text dimColor>
                                Start: #
                                {gradientStartHex}
                            </Text>
                        )}
                        <Text>
                            #
                            {gradientHexInput}
                            <Text dimColor>{gradientHexInput.length < 6 ? '_'.repeat(6 - gradientHexInput.length) : ''}</Text>
                        </Text>
                        <Text> </Text>
                        <Text dimColor>Press Enter when done, ESC to go back</Text>
                    </Box>
                </Box>
            );
        }

        return (
            <Box flexDirection='column'>
                <Text bold>Select Gradient - Override FG Color</Text>
                <Box marginTop={1}>
                    <Text dimColor>↑↓ to select, Enter to apply, ESC to cancel</Text>
                </Box>
                <Box marginTop={1} flexDirection='column'>
                    {GRADIENT_PRESET_NAMES.map((name, idx) => (
                        <Text key={name}>
                            {idx === gradientIndex ? '▶ ' : '  '}
                            {applyColors(name, `gradient:${name}`, undefined, idx === gradientIndex, level)}
                        </Text>
                    ))}
                    <Text key='custom'>
                        {gradientIndex === GRADIENT_PRESET_NAMES.length ? '▶ ' : '  '}
                        Custom (enter two hex stops)
                    </Text>
                </Box>
            </Box>
        );
    }

    return (
        <Box flexDirection='column'>
            <Text bold>Global Overrides</Text>
            <Text dimColor>Configure automatic padding and separators between widgets</Text>
            {isPowerlineEnabled && (
                <Box marginTop={1}>
                    <Text color='yellow'>⚠ Some options are disabled while Powerline mode is active</Text>
                </Box>
            )}
            <Box marginTop={1} />

            {editingPadding ? (
                <Box flexDirection='column'>
                    <Box>
                        <Text>Enter default padding (applied per the Padding Side setting): </Text>
                        <Text color='cyan'>{paddingInput ? `"${paddingInput}"` : '(empty)'}</Text>
                    </Box>
                    <Text dimColor>Press Enter to save, ESC to cancel</Text>
                </Box>
            ) : editingSeparator ? (
                <Box flexDirection='column'>
                    <Box>
                        <Text>Enter default separator (placed between widgets): </Text>
                        <Text color='cyan'>{separatorInput ? `"${separatorInput}"` : '(empty - no separator will be added)'}</Text>
                    </Box>
                    <Text dimColor>Press Enter to save, ESC to cancel</Text>
                </Box>
            ) : confirmingSeparator ? (
                <Box flexDirection='column'>
                    <Box marginBottom={1}>
                        <Text color='yellow'>⚠ Warning: Setting a default separator will remove all existing manual separators from your status lines.</Text>
                    </Box>
                    <Box>
                        <Text>New default separator: </Text>
                        <Text color='cyan'>{separatorInput ? `"${separatorInput}"` : '(empty)'}</Text>
                    </Box>
                    <Box marginTop={1}>
                        <Text>Do you want to continue? </Text>
                    </Box>
                    <Box marginTop={1}>
                        <ConfirmDialog
                            inline={true}
                            onConfirm={() => {
                                // Remove all manual separators from lines
                                const updatedSettings = {
                                    ...settings,
                                    defaultSeparator: separatorInput,
                                    lines: settings.lines.map(line => line.filter(item => item.type !== 'separator')
                                    )
                                };
                                onUpdate(updatedSettings);
                                setConfirmingSeparator(false);
                            }}
                            onCancel={() => {
                                // Cancel without applying changes
                                setSeparatorInput(settings.defaultSeparator ?? '');
                                setConfirmingSeparator(false);
                            }}
                        />
                    </Box>
                </Box>
            ) : (
                <>
                    <Box>
                        <Text>      Global Bold: </Text>
                        <Text color={globalBold ? 'green' : 'red'}>{globalBold ? '✓ Enabled' : '✗ Disabled'}</Text>
                        <Text dimColor> - Press (o) to toggle</Text>
                    </Box>

                    <Box>
                        <Text>  Minimalist Mode: </Text>
                        <Text color={minimalistMode ? 'green' : 'red'}>{minimalistMode ? '✓ Enabled' : '✗ Disabled'}</Text>
                        <Text dimColor> - Press (m) to toggle</Text>
                    </Box>

                    <Box>
                        <Text>  Compact Labels: </Text>
                        <Text color={compactLabels ? 'green' : 'red'}>{compactLabels ? '✓ Enabled' : '✗ Disabled'}</Text>
                        <Text dimColor> - Press (j) to toggle</Text>
                    </Box>

                    <Box>
                        <Text>Number Formatting: </Text>
                        <Text color='cyan'>{settings.numberFormat ? 'customized' : '(defaults)'}</Text>
                        <Text dimColor> - Press (n) to configure per-type</Text>
                    </Box>

                    <Box>
                        <Text>  Default Padding: </Text>
                        {/* One Text, because Ink measures a toned or joined emoji as
                            several columns and a sibling Text would overwrite its end */}
                        <Text>
                            <Text color='cyan'>{settings.defaultPadding ? `"${settings.defaultPadding}"` : '(none)'}</Text>
                            <Text dimColor> - Press (p) to edit</Text>
                        </Text>
                    </Box>

                    <Box>
                        <Text>     Padding Side: </Text>
                        <Text color='cyan'>{settings.defaultPaddingSide === 'left' ? 'Left only' : settings.defaultPaddingSide === 'right' ? 'Right only' : 'Both'}</Text>
                        <Text dimColor> - Press (d) to cycle</Text>
                    </Box>

                    <Box>
                        <Text>Override FG Color: </Text>
                        {(() => {
                            const fgColor = settings.overrideForegroundColor ?? 'none';
                            if (fgColor === 'none') {
                                return <Text color='gray'>(none)</Text>;
                            } else if (fgColor.startsWith('gradient:')) {
                                const body = fgColor.substring(9);
                                const displayName = GRADIENT_PRESET_NAMES.includes(body.toLowerCase())
                                    ? `Gradient: ${body.toLowerCase()}`
                                    : `Gradient: ${body}`;
                                const level = getColorLevelString(settings.colorLevel);
                                return <Text>{applyColors(displayName, fgColor, undefined, false, level)}</Text>;
                            } else {
                                const displayName = getColorDisplayName(fgColor);
                                const fgChalk = getChalkColor(fgColor, 'ansi16', false);
                                const display = fgChalk ? fgChalk(displayName) : displayName;
                                return <Text>{display}</Text>;
                            }
                        })()}
                        <Text dimColor> - (f) cycle, (g) gradient, (x) clear</Text>
                    </Box>

                    <Box>
                        <Text>Override BG Color: </Text>
                        {isPowerlineEnabled ? (
                            <Text dimColor>[disabled - Powerline active]</Text>
                        ) : (
                            <>
                                {(() => {
                                    const bgColor = settings.overrideBackgroundColor ?? 'none';
                                    if (bgColor === 'none') {
                                        return <Text color='gray'>(none)</Text>;
                                    } else {
                                        const displayName = getColorDisplayName(bgColor);
                                        const bgChalk = getChalkColor(bgColor, 'ansi16', true);
                                        const display = bgChalk ? bgChalk(` ${displayName} `) : displayName;
                                        return <Text>{display}</Text>;
                                    }
                                })()}
                                <Text dimColor> - (b) cycle, (c) clear</Text>
                            </>
                        )}
                    </Box>

                    <Box>
                        <Text>   Inherit Colors: </Text>
                        {isPowerlineEnabled ? (
                            <Text dimColor>[disabled - Powerline active]</Text>
                        ) : (
                            <>
                                <Text color={inheritColors ? 'green' : 'red'}>{inheritColors ? '✓ Enabled' : '✗ Disabled'}</Text>
                                <Text dimColor> - Press (i) to toggle</Text>
                            </>
                        )}
                    </Box>

                    <Box>
                        <Text>Default Separator: </Text>
                        {isPowerlineEnabled ? (
                            <Text dimColor>[disabled - Powerline active]</Text>
                        ) : (
                            // One Text, as for Default Padding
                            <Text>
                                <Text color='cyan'>{settings.defaultSeparator ? `"${settings.defaultSeparator}"` : '(none)'}</Text>
                                <Text dimColor> - Press (s) to edit</Text>
                            </Text>
                        )}
                    </Box>

                    <Box marginTop={2}>
                        <Text dimColor>Press ESC to go back</Text>
                    </Box>

                    <Box marginTop={1} flexDirection='column'>
                        <Text dimColor wrap='wrap'>
                            Note: These settings are applied during rendering and don't add widgets to your widget list.
                        </Text>
                        <Text dimColor wrap='wrap'>
                            • Padding Side: Choose whether default padding applies to both sides, left only, or right only
                        </Text>
                        <Text dimColor wrap='wrap'>
                            • Inherit colors: Separators will use colors from the preceding widget
                        </Text>
                        <Text dimColor wrap='wrap'>
                            • Global Bold: Makes all text bold regardless of individual settings
                        </Text>
                        <Text dimColor wrap='wrap'>
                            • Minimalist Mode: Strips decorative prefixes and labels from widgets
                        </Text>
                        <Text dimColor wrap='wrap'>
                            • Compact Labels: Uses short label presets (M:, Ctx:, $) on labeled widgets
                        </Text>
                        <Text dimColor wrap='wrap'>
                            • Override colors: All widgets will use these colors instead of their configured colors
                        </Text>
                    </Box>
                </>
            )}
        </Box>
    );
};
