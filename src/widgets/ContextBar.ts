import type { RenderContext } from '../types/RenderContext';
import type { Settings } from '../types/Settings';
import type {
    CustomKeybind,
    Widget,
    WidgetEditorDisplay,
    WidgetItem
} from '../types/Widget';
import { getContextWindowMetrics } from '../utils/context-window';
import {
    getContextConfig,
    getContextWindowEnvOverride,
    getModelContextIdentifier
} from '../utils/model-context';
import {
    formatPercent,
    resolveNumberFormat
} from '../utils/number-format';
import { formatTokens } from '../utils/renderer';
import { makeUsageProgressBar } from '../utils/usage';

import {
    isMetadataFlagEnabled,
    toggleMetadataFlag
} from './shared/metadata';
import { makeLineProgressBar } from './shared/progress-bar';
import { formatRawOrLabeledValue } from './shared/raw-or-labeled';
import { makeSliderBar } from './shared/usage-display';

const LABEL = 'Context: ';
const COMPACT_WINDOW_KEY = 'compactWindow';
const TOGGLE_COMPACT_WINDOW_ACTION = 'toggle-compact-window';

type DisplayMode = 'progress' | 'progress-short' | 'slider' | 'slider-only' | 'line';

function getDisplayMode(item: WidgetItem): DisplayMode {
    const mode = item.metadata?.display;
    if (mode === 'progress' || mode === 'slider' || mode === 'slider-only' || mode === 'line') {
        return mode;
    }
    return 'progress-short';
}

function isBarSliderMode(mode: DisplayMode): boolean {
    return mode === 'slider' || mode === 'slider-only';
}

/**
 * The window size behind a reported percentage, which the payload doesn't include.
 *
 * @remarks
 * Claude Code 2.1.336+ reports the percentage of the auto-compact window, or of
 * the full window when auto-compact is off; older versions always use the full
 * window. The percentage may be a whole number, so this picks the roundest size
 * within a point of it, which keeps the total steady between renders. Null when
 * the percentage is too low to be precise, or capped at 100.
 */
function inferReportedWindow(used: number, percent: number, fullWindow: number): number | null {
    if (percent < 10 || percent >= 100) {
        return null;
    }

    const smallest = (used * 100) / (percent + 1);
    const largest = (used * 100) / (percent - 1);
    const estimate = (used * 100) / percent;
    const candidates = [fullWindow, ...[100000, 50000, 10000, 1000].map(step => Math.round(estimate / step) * step)];
    return candidates.find(size => size >= smallest && size <= largest) ?? estimate;
}

export class ContextBarWidget implements Widget {
    getDefaultColor(): string { return 'blue'; }
    getDescription(): string { return 'Shows context usage as a progress bar'; }
    getDisplayName(): string { return 'Context Bar'; }
    getCategory(): string { return 'Context'; }
    getLabelPrefix(): string { return LABEL; }

    getEditorDisplay(item: WidgetItem): WidgetEditorDisplay {
        const mode = getDisplayMode(item);
        const modifiers: string[] = [];

        if (mode === 'progress-short') {
            modifiers.push('medium bar');
        } else if (mode === 'slider') {
            modifiers.push('short bar');
        } else if (mode === 'slider-only') {
            modifiers.push('short bar only');
        } else if (mode === 'line') {
            modifiers.push('line bar');
        }

        if (isMetadataFlagEnabled(item, COMPACT_WINDOW_KEY)) {
            modifiers.push('compact window');
        }

        return {
            displayText: this.getDisplayName(),
            modifierText: modifiers.length > 0 ? `(${modifiers.join(', ')})` : undefined
        };
    }

    handleEditorAction(action: string, item: WidgetItem): WidgetItem | null {
        if (action === TOGGLE_COMPACT_WINDOW_ACTION) {
            return toggleMetadataFlag(item, COMPACT_WINDOW_KEY);
        }

        if (action !== 'toggle-progress') {
            return null;
        }

        const currentMode = getDisplayMode(item);
        const nextMode: DisplayMode = currentMode === 'progress-short'
            ? 'progress'
            : currentMode === 'progress'
                ? 'slider'
                : currentMode === 'slider'
                    ? 'slider-only'
                    : currentMode === 'slider-only'
                        ? 'line'
                        : 'progress-short';

        return {
            ...item,
            metadata: {
                ...(item.metadata ?? {}),
                display: nextMode
            }
        };
    }

    render(item: WidgetItem, context: RenderContext, settings: Settings): string | null {
        const displayMode = getDisplayMode(item);
        const tokenFormat = resolveNumberFormat('token', item, settings);
        const percentFormat = resolveNumberFormat('percent', item, settings);

        if (context.isPreview) {
            const usedDisplay = formatTokens(50000, tokenFormat, 0);
            const totalDisplay = formatTokens(200000, tokenFormat, 0);
            const percentDisplay = formatPercent(25, percentFormat, 0);
            if (isBarSliderMode(displayMode)) {
                const slider = makeSliderBar(25);
                const sliderDisplay = displayMode === 'slider' ? `${slider} ${usedDisplay}/${totalDisplay} (${percentDisplay})` : slider;
                return formatRawOrLabeledValue(item, this.getLabelPrefix(), sliderDisplay);
            }
            const barWidth = displayMode === 'progress' ? 32 : 16;
            const previewBar = displayMode === 'line' ? makeLineProgressBar(25) : makeUsageProgressBar(25, barWidth);
            const previewDisplay = `${previewBar} ${usedDisplay}/${totalDisplay} (${percentDisplay})`;
            return formatRawOrLabeledValue(item, this.getLabelPrefix(), previewDisplay);
        }

        const contextWindowMetrics = getContextWindowMetrics(context.data);

        const modelIdentifier = getModelContextIdentifier(context.data?.model);
        const total = getContextConfig(modelIdentifier, contextWindowMetrics.windowSize).maxTokens;
        let used = contextWindowMetrics.contextLengthTokens;

        if (used === null && context.tokenMetrics) {
            used = context.tokenMetrics.contextLength;
        }

        if (used === null || total <= 0) {
            return null;
        }

        // usedPercentage is worked out from the full window when none is reported,
        // and an explicit window override replaces the reported window.
        const usesReportedPercent = isMetadataFlagEnabled(item, COMPACT_WINDOW_KEY)
            && typeof context.data?.context_window?.used_percentage === 'number'
            && getContextWindowEnvOverride() === null;
        const reportedPercent = usesReportedPercent ? contextWindowMetrics.usedPercentage : null;
        const shownTotal = reportedPercent === null ? total : inferReportedWindow(used, reportedPercent, total);
        const percent = reportedPercent ?? (used / total) * 100;
        const clampedPercent = Math.max(0, Math.min(100, percent));
        const usedDisplay = formatTokens(used, tokenFormat, 0);
        const tokensDisplay = shownTotal === null ? usedDisplay : `${usedDisplay}/${formatTokens(shownTotal, tokenFormat, 0)}`;
        const percentDisplay = formatPercent(clampedPercent, percentFormat, 0);

        if (isBarSliderMode(displayMode)) {
            const slider = makeSliderBar(clampedPercent);
            const sliderDisplay = displayMode === 'slider' ? `${slider} ${tokensDisplay} (${percentDisplay})` : slider;
            return formatRawOrLabeledValue(item, this.getLabelPrefix(), sliderDisplay);
        }

        const barWidth = displayMode === 'progress' ? 32 : 16;
        const bar = displayMode === 'line' ? makeLineProgressBar(clampedPercent) : makeUsageProgressBar(clampedPercent, barWidth);
        const display = `${bar} ${tokensDisplay} (${percentDisplay})`;

        return formatRawOrLabeledValue(item, this.getLabelPrefix(), display);
    }

    getCustomKeybinds(): CustomKeybind[] {
        return [
            { key: 'p', label: '(p)rogress toggle', action: 'toggle-progress' },
            { key: 'w', label: 'compact (w)indow', action: TOGGLE_COMPACT_WINDOW_ACTION }
        ];
    }

    supportsRawValue(): boolean { return true; }

    supportsColors(item: WidgetItem): boolean { return true; }
    supportsNumberFormat(): boolean { return true; }
}
