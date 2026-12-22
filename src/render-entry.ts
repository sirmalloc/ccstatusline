import chalk from 'chalk';

import type { SkillsMetrics } from './types';
import type { RenderContext } from './types/RenderContext';
import type { StatusJSON } from './types/StatusJSON';
import { StatusJSONSchema } from './types/StatusJSON';
import type { WidgetItem } from './types/Widget';
import {
    getVisibleText,
    replaceSpacesForOutput
} from './utils/ansi';
import { prefetchClaudeStatusIfNeeded } from './utils/claude-service-status';
import { updateColorMap } from './utils/colors';
import { ZERO_COMPACTION_STATS } from './utils/compaction';
import {
    getConfigLoadError,
    initConfigPath,
    loadSettings,
    saveSettings
} from './utils/config';
import { getContextWindowContextLengthTokens } from './utils/context-window';
import { getTranscriptAnalysis } from './utils/jsonl';
import { advanceGlobalPowerlineThemeIndex } from './utils/powerline-theme-index';
import {
    buildConfigWarningBadge,
    calculateMaxWidthsFromPreRendered,
    countPowerlineStartCapSlots,
    preRenderAllWidgets,
    renderStatusLine
} from './utils/renderer';
import { advanceGlobalSeparatorIndex } from './utils/separator-index';
import { computeSessionForecastIfNeeded } from './utils/session-forecast-prefetch';
import { getDefaultSessionUsageHistoryDeps } from './utils/session-usage-history';
import { getSkillsMetrics } from './utils/skills';
import {
    getWidgetSpeedWindowSeconds,
    isWidgetSpeedWindowEnabled
} from './utils/speed-window';
import { getTerminalWidth } from './utils/terminal';
import { sanitizeTerminalText } from './utils/terminal-sanitize';
import { fetchAccountEmail } from './utils/usage';
import { prefetchUsageDataIfNeeded } from './utils/usage-prefetch';
import { ensureWindowsUtf8CodePage } from './utils/windows-code-page';

const TOKEN_METRIC_WIDGET_TYPES = new Set([
    'tokens-input',
    'tokens-output',
    'tokens-cached',
    'tokens-total'
]);

const CACHE_METRIC_WIDGET_TYPES = new Set([
    'cache-hit-rate',
    'cache-read',
    'cache-write'
]);

const CONTEXT_FALLBACK_WIDGET_TYPES = new Set([
    'context-length',
    'context-percentage',
    'context-percentage-usable',
    'context-bar'
]);

const SPEED_WIDGET_TYPES = new Set([
    'output-speed',
    'input-speed',
    'total-speed'
]);

function hasSessionDurationInStatusJson(data: StatusJSON): boolean {
    const durationMs = data.cost?.total_duration_ms;
    return typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0;
}

function needsTranscriptTokenMetrics(lines: WidgetItem[][], data: StatusJSON): boolean {
    const hasContextWindowLength = getContextWindowContextLengthTokens(data) !== null;
    for (const line of lines) {
        for (const item of line) {
            if (TOKEN_METRIC_WIDGET_TYPES.has(item.type)) {
                return true;
            }
            if (CACHE_METRIC_WIDGET_TYPES.has(item.type) && item.metadata?.scope === 'session') {
                return true;
            }
            if (!hasContextWindowLength && CONTEXT_FALLBACK_WIDGET_TYPES.has(item.type)) {
                return true;
            }
        }
    }
    return false;
}

export async function renderMultipleLines(data: StatusJSON, rawData: Record<string, unknown>): Promise<void> {
    const settings = await loadSettings();
    const configError = getConfigLoadError();

    // Set global chalk level based on settings
    chalk.level = settings.colorLevel;

    // Update color map after setting chalk level
    updateColorMap();

    // Get all lines to render
    const lines = settings.lines;

    // Check which data sources configured widgets actually need
    const hasSessionClock = lines.some(line => line.some(item => item.type === 'session-clock'));
    const hasSpeedItems = lines.some(line => line.some(item => SPEED_WIDGET_TYPES.has(item.type)));
    const hasCompactionWidget = lines.some(line => line.some(item => item.type === 'compaction-counter'));
    const hasThinkingEffortWidget = lines.some(line => line.some(item => item.type === 'thinking-effort'));
    const hasSessionNameWidget = lines.some(line => line.some(item => item.type === 'session-name'));
    const hasAccountEmailWidget = lines.some(line => line.some(item => item.type === 'claude-account-email'));
    const hasSkillsWidget = lines.some(line => line.some(item => item.type === 'skills'));

    const needsTokenMetrics = needsTranscriptTokenMetrics(lines, data);
    const needsSessionDuration = hasSessionClock && !hasSessionDurationInStatusJson(data);
    const needsTranscriptThinkingEffort = hasThinkingEffortWidget
        && (!data.effort || !('level' in data.effort));
    const needsTranscriptAnalysis = needsTokenMetrics
        || needsSessionDuration
        || hasSpeedItems
        || hasCompactionWidget
        || needsTranscriptThinkingEffort
        || hasSessionNameWidget;

    const requestedSpeedWindows = new Set<number>();
    if (hasSpeedItems) {
        for (const line of lines) {
            for (const item of line) {
                if (SPEED_WIDGET_TYPES.has(item.type) && isWidgetSpeedWindowEnabled(item)) {
                    requestedSpeedWindows.add(getWidgetSpeedWindowSeconds(item));
                }
            }
        }
    }

    const transcriptAnalysisPromise = data.transcript_path && needsTranscriptAnalysis
        ? getTranscriptAnalysis(data.transcript_path, {
            includeTokenMetrics: needsTokenMetrics,
            includeSessionDuration: needsSessionDuration,
            includeSpeedMetrics: hasSpeedItems,
            includeSubagents: true,
            speedWindowSeconds: Array.from(requestedSpeedWindows),
            includeCompactionStats: hasCompactionWidget,
            includeThinkingEffort: needsTranscriptThinkingEffort,
            includeSessionName: hasSessionNameWidget
        })
        : Promise.resolve(null);
    const [transcriptAnalysis, usageData, claudeStatusData, accountEmail] = await Promise.all([
        transcriptAnalysisPromise,
        prefetchUsageDataIfNeeded(lines, data),
        prefetchClaudeStatusIfNeeded(lines),
        hasAccountEmailWidget ? fetchAccountEmail() : Promise.resolve(undefined)
    ]);
    const sessionForecast = computeSessionForecastIfNeeded(lines, usageData, getDefaultSessionUsageHistoryDeps(data, usageData));

    const tokenMetrics = needsTokenMetrics ? (transcriptAnalysis?.tokenMetrics ?? null) : null;
    const sessionDuration = transcriptAnalysis?.sessionDuration ?? null;
    const speedMetrics = transcriptAnalysis?.speedMetricsCollection?.sessionAverage ?? null;
    const windowedSpeedMetrics = transcriptAnalysis?.speedMetricsCollection?.windowed ?? null;

    let skillsMetrics: SkillsMetrics | null = null;
    if (hasSkillsWidget && data.session_id) {
        skillsMetrics = getSkillsMetrics(data.session_id);
    }

    const compactionData = hasCompactionWidget
        ? (transcriptAnalysis?.compactionData ?? ZERO_COMPACTION_STATS)
        : null;

    // Create render context
    const context: RenderContext = {
        data,
        rawData,
        tokenMetrics,
        speedMetrics,
        windowedSpeedMetrics,
        usageData,
        sessionForecast,
        claudeStatusData,
        accountEmail,
        sessionDuration,
        transcriptSessionName: hasSessionNameWidget
            ? (transcriptAnalysis?.sessionName ?? null)
            : undefined,
        transcriptThinkingEffort: needsTranscriptThinkingEffort
            ? (transcriptAnalysis?.thinkingEffort ?? null)
            : undefined,
        skillsMetrics,
        compactionData,
        terminalWidth: getTerminalWidth({
            sessionId: data.session_id,
            ttlSeconds: settings.terminalWidthCacheTtlSeconds
        }),
        isPreview: false,
        minimalist: settings.minimalistMode,
        gitCacheTtlSeconds: settings.gitCacheTtlSeconds,
        customCommandCacheTtlSeconds: settings.customCommandCacheTtlSeconds,
        gitReviewNeedsChecks: lines.some(line => line.some(item => item.type === 'git-ci-status'))
    };

    // Always pre-render all widgets once (for efficiency)
    const preRenderedLines = preRenderAllWidgets(lines, settings, context);
    const preCalculatedMaxWidths = calculateMaxWidthsFromPreRendered(preRenderedLines, settings);

    // Render each line using pre-rendered content
    let globalSeparatorIndex = 0;
    let globalPowerlineThemeIndex = 0;
    let globalPowerlineStartCapIndex = 0;
    let configBadgePrepended = false;
    for (let i = 0; i < lines.length; i++) {
        const lineItems = lines[i];
        if (lineItems && lineItems.length > 0) {
            const preRenderedWidgets = preRenderedLines[i] ?? [];
            const lineContext = {
                ...context,
                lineIndex: i,
                globalSeparatorIndex,
                globalPowerlineThemeIndex,
                globalPowerlineStartCapIndex
            };
            let line = renderStatusLine(lineItems, settings, lineContext, preRenderedWidgets, preCalculatedMaxWidths);

            // Only output the line if it has content (not just ANSI codes)
            // Strip ANSI codes to check if there's actual text
            const strippedLine = getVisibleText(line).trim();
            if (strippedLine.length > 0) {
                if (configError && !configBadgePrepended) {
                    // On the error path settings are always inMemoryDefaults(), whose separators render as ' | '.
                    line = `${buildConfigWarningBadge(settings.colorLevel)} | ${line}`;
                    configBadgePrepended = true;
                }

                // Replace spaces with characters VS Code won't trim (see replaceSpacesForOutput)
                // The renderer's own output is colors and links; this is the last
                // stop before the terminal for anything else (separators, settings)
                let outputLine = replaceSpacesForOutput(sanitizeTerminalText(line));

                // Add reset code at the beginning to override Claude Code's dim setting
                outputLine = '\x1b[0m' + outputLine;
                console.log(outputLine);

                globalSeparatorIndex = advanceGlobalSeparatorIndex(globalSeparatorIndex, lineItems, preRenderedWidgets);
                if (settings.powerline.enabled) {
                    globalPowerlineStartCapIndex += countPowerlineStartCapSlots(lineItems, preRenderedWidgets);
                }
                if (settings.powerline.enabled && settings.powerline.continueThemeAcrossLines) {
                    globalPowerlineThemeIndex = advanceGlobalPowerlineThemeIndex(globalPowerlineThemeIndex, preRenderedWidgets);
                }
            }
        }
    }

    // Defensive fallback: if no content line was emitted, ensure the warning is not lost
    if (configError && !configBadgePrepended) {
        console.log('\x1b[0m' + replaceSpacesForOutput(buildConfigWarningBadge(settings.colorLevel)));
    }

    // Check if there's an update message to display
    if (settings.updatemessage?.message
        && settings.updatemessage.message.trim() !== ''
        && settings.updatemessage.remaining
        && settings.updatemessage.remaining > 0) {
        // Display the message
        console.log(sanitizeTerminalText(settings.updatemessage.message));

        // Decrement the remaining count
        const newRemaining = settings.updatemessage.remaining - 1;

        // Update or remove the updatemessage
        if (newRemaining <= 0) {
            // Remove the entire updatemessage block
            const { updatemessage, ...newSettings } = settings;
            await saveSettings(newSettings);
        } else {
            // Update the remaining count
            await saveSettings({
                ...settings,
                updatemessage: {
                    ...settings.updatemessage,
                    remaining: newRemaining
                }
            });
        }
    }
}

export async function runPipedRender(parsed: unknown, configPath: string | undefined): Promise<void> {
    ensureWindowsUtf8CodePage();
    initConfigPath(configPath);

    // Widgets read the validated copy; custom commands get the JSON
    // as it arrived. Validation fails for anything but an object.
    const rawData = parsed as Record<string, unknown>;
    const result = StatusJSONSchema.safeParse(rawData);
    if (!result.success) {
        console.error('Invalid status JSON format:', result.error.message);
        process.exit(1);
    }

    await renderMultipleLines(result.data, rawData);
}
