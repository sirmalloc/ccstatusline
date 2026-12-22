import * as fs from 'node:fs';
import path from 'node:path';

import type {
    SpeedMetrics,
    TokenMetrics,
    TranscriptLine
} from '../types';
import type { CompactionData } from '../types/RenderContext';

import {
    accumulateCompactionStats,
    createCompactionStats,
    getCompactBoundaryPostTokens,
    isCompactBoundary
} from './compaction';
import {
    contextLengthFromUsageTokens,
    parseUsageTokens,
    type UsageTokens
} from './context-window';
import {
    iterateJsonlLines,
    parseJsonlLine,
    scanJsonlLinesFromOffsetSync
} from './jsonl-lines';
import {
    getThinkingEffortUpdate,
    type ResolvedThinkingEffort
} from './jsonl-metadata';
import { getSessionNameFromRecord } from './jsonl-session';
import {
    MIN_CACHEABLE_TRANSCRIPT_BYTES,
    computeTranscriptFingerprints,
    readTranscriptCache,
    writeTranscriptCache,
    type SerializedTokenMetricState
} from './jsonl-transcript-cache';

export interface SpeedMetricsCollection {
    sessionAverage: SpeedMetrics;
    windowed: Record<string, SpeedMetrics>;
}

export interface TranscriptAnalysisOptions {
    includeTokenMetrics?: boolean;
    includeSessionDuration?: boolean;
    includeSpeedMetrics?: boolean;
    includeSubagents?: boolean;
    speedWindowSeconds?: number[];
    includeCompactionStats?: boolean;
    includeThinkingEffort?: boolean;
    includeSessionName?: boolean;
}

export interface TranscriptAnalysis {
    tokenMetrics: TokenMetrics;
    sessionDuration: string | null;
    speedMetricsCollection: SpeedMetricsCollection | null;
    compactionData: CompactionData | null;
    thinkingEffort: ResolvedThinkingEffort | undefined;
    sessionName: string | null;
}

interface TranscriptScanOptions extends TranscriptAnalysisOptions { includeTokenMetrics?: boolean }

interface TranscriptScanResult {
    tokenMetrics: TokenMetrics | null;
    sessionDuration: string | null;
    speedMetricsCollection: SpeedMetricsCollection | null;
    compactionData: CompactionData | null;
    thinkingEffort: ResolvedThinkingEffort | undefined;
    sessionName: string | null;
}

interface SpeedInterval {
    startMs: number;
    endMs: number;
}

interface SpeedRequest {
    inputTokens: number;
    outputTokens: number;
    assistantTimestampMs: number | null;
    intervals: SpeedInterval[];
}

interface CollectedSpeedMetrics {
    requests: SpeedRequest[];
    latestTimestampMs: number | null;
}

interface TokenMetricEntry {
    usage: UsageTokens;
    stopReason: string | null | undefined;
    timestampMs: number | null;
    isMainChain: boolean;
    messageId: string | null;
}

interface TokenMetricAccumulator {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    mostRecentMainChainUsage: UsageTokens | null;
    mostRecentTimestampMs: number | null;
    mostRecentPostCompactionUsage: UsageTokens | null;
    mostRecentPostCompactionTimestampMs: number | null;
}

interface TokenMetricState {
    metrics: TokenMetricAccumulator;
    hasStopReasonField: boolean;
    countedOutputByMessageId: Map<string, number>;
    lastUsageEntry: TokenMetricEntry | null;
    sawCompactBoundary: boolean;
    boundaryAfterLastUsage: boolean;
    lastCompactBoundaryPostTokens: number | null;
}

function createEmptyTokenMetrics(): TokenMetrics {
    return {
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 0,
        contextLength: 0
    };
}

function createTokenMetricAccumulator(): TokenMetricAccumulator {
    return {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        mostRecentMainChainUsage: null,
        mostRecentTimestampMs: null,
        mostRecentPostCompactionUsage: null,
        mostRecentPostCompactionTimestampMs: null
    };
}

function resetPostCompactionUsage(accumulator: TokenMetricAccumulator): void {
    accumulator.mostRecentPostCompactionUsage = null;
    accumulator.mostRecentPostCompactionTimestampMs = null;
}

function accumulateTokenMetricEntry(
    accumulator: TokenMetricAccumulator,
    entry: TokenMetricEntry,
    includePostCompactionUsage: boolean
): void {
    const { usage } = entry;
    accumulator.inputTokens += usage.input;
    accumulator.outputTokens += usage.output;
    accumulator.cacheReadTokens += usage.read;
    accumulator.cacheCreationTokens += usage.creation;

    if (!entry.isMainChain || entry.timestampMs === null) {
        return;
    }

    if (accumulator.mostRecentTimestampMs === null || entry.timestampMs > accumulator.mostRecentTimestampMs) {
        accumulator.mostRecentTimestampMs = entry.timestampMs;
        accumulator.mostRecentMainChainUsage = usage;
    }
    if (includePostCompactionUsage
        && (accumulator.mostRecentPostCompactionTimestampMs === null
            || entry.timestampMs > accumulator.mostRecentPostCompactionTimestampMs)) {
        accumulator.mostRecentPostCompactionTimestampMs = entry.timestampMs;
        accumulator.mostRecentPostCompactionUsage = usage;
    }
}

function createTokenMetricState(): TokenMetricState {
    return {
        metrics: createTokenMetricAccumulator(),
        hasStopReasonField: false,
        countedOutputByMessageId: new Map(),
        lastUsageEntry: null,
        sawCompactBoundary: false,
        boundaryAfterLastUsage: false,
        lastCompactBoundaryPostTokens: null
    };
}

// Count each message once even when another response separates its content
// blocks. Keep the maximum output and the first counted context snapshot, as
// consecutive duplicates did; records without an id still count independently.
function accumulateCumulativeTokenEntry(
    state: TokenMetricState,
    entry: TokenMetricEntry,
    includePostCompactionUsage: boolean
): void {
    const previousOutput = entry.messageId === null
        ? undefined
        : state.countedOutputByMessageId.get(entry.messageId);
    if (entry.messageId !== null && previousOutput !== undefined) {
        const outputDelta = entry.usage.output - previousOutput;
        if (outputDelta > 0) {
            state.countedOutputByMessageId.set(entry.messageId, entry.usage.output);
            state.metrics.outputTokens += outputDelta;
        }
        return;
    }

    if (entry.messageId !== null) {
        state.countedOutputByMessageId.set(entry.messageId, entry.usage.output);
    }
    accumulateTokenMetricEntry(state.metrics, entry, includePostCompactionUsage);
}

function collectTokenMetricRecord(state: TokenMetricState, data: TranscriptLine | null, timestampMs: number | null): void {
    const compactBoundary = isCompactBoundary(data);
    if (compactBoundary) {
        state.sawCompactBoundary = true;
        state.boundaryAfterLastUsage = true;
        state.lastCompactBoundaryPostTokens = getCompactBoundaryPostTokens(data);
        resetPostCompactionUsage(state.metrics);
    }

    const message = data?.message;
    const usage = message?.usage;
    if (usage) {
        const rawMessageId = message.id;
        const entry: TokenMetricEntry = {
            usage: parseUsageTokens(usage),
            stopReason: message.stop_reason,
            timestampMs,
            isMainChain: data?.isSidechain !== true && !data?.isApiErrorMessage,
            messageId: typeof rawMessageId === 'string' && rawMessageId.length > 0 ? rawMessageId : null
        };

        const hasStopReason = Object.prototype.hasOwnProperty.call(message, 'stop_reason');
        if (hasStopReason && !state.hasStopReasonField) {
            state.hasStopReasonField = true;
            state.metrics = createTokenMetricAccumulator();
            state.countedOutputByMessageId.clear();
        }
        if (!state.hasStopReasonField || entry.stopReason) {
            accumulateCumulativeTokenEntry(state, entry, !compactBoundary);
        }
        state.lastUsageEntry = entry;
        state.boundaryAfterLastUsage = compactBoundary;
    }
}

function finishTokenMetrics(state: TokenMetricState): TokenMetrics {
    if (state.hasStopReasonField && state.lastUsageEntry?.stopReason === null) {
        accumulateCumulativeTokenEntry(state, state.lastUsageEntry, !state.boundaryAfterLastUsage);
    }

    const contextLengthFromUsage = (usage: UsageTokens | null): number | null => usage
        ? contextLengthFromUsageTokens(usage)
        : null;
    const contextLength = state.sawCompactBoundary
        ? (contextLengthFromUsage(state.metrics.mostRecentPostCompactionUsage) ?? state.lastCompactBoundaryPostTokens ?? 0)
        : (contextLengthFromUsage(state.metrics.mostRecentMainChainUsage) ?? 0);
    const cachedTokens = state.metrics.cacheReadTokens + state.metrics.cacheCreationTokens;

    return {
        inputTokens: state.metrics.inputTokens,
        outputTokens: state.metrics.outputTokens,
        cachedTokens,
        cacheReadTokens: state.metrics.cacheReadTokens,
        cacheCreationTokens: state.metrics.cacheCreationTokens,
        totalTokens: state.metrics.inputTokens + state.metrics.outputTokens + cachedTokens,
        contextLength
    };
}

function collectAgentIds(value: unknown, agentIds: Set<string>) {
    if (!value || typeof value !== 'object') {
        return;
    }

    if (Array.isArray(value)) {
        for (const item of value) {
            collectAgentIds(item, agentIds);
        }
        return;
    }

    for (const [key, nestedValue] of Object.entries(value)) {
        if (key === 'agentId' && typeof nestedValue === 'string' && nestedValue.trim() !== '') {
            agentIds.add(nestedValue);
            continue;
        }

        collectAgentIds(nestedValue, agentIds);
    }
}

function parseTimestampMs(value: string | undefined): number | null {
    if (!value) {
        return null;
    }

    const timestampMs = Date.parse(value);
    return Number.isNaN(timestampMs) ? null : timestampMs;
}

function mergeIntervals(intervals: SpeedInterval[]): SpeedInterval[] {
    if (intervals.length === 0) {
        return [];
    }

    const sorted = intervals
        .slice()
        .sort((a, b) => a.startMs - b.startMs);
    const first = sorted[0];
    if (!first) {
        return [];
    }
    const merged: SpeedInterval[] = [{ ...first }];

    for (let i = 1; i < sorted.length; i++) {
        const current = sorted[i];
        const last = merged[merged.length - 1];
        if (!current || !last) {
            continue;
        }

        if (current.startMs <= last.endMs) {
            last.endMs = Math.max(last.endMs, current.endMs);
        } else {
            merged.push({ ...current });
        }
    }

    return merged;
}

function getIntervalsDurationMs(intervals: SpeedInterval[]): number {
    return intervals.reduce((total, interval) => total + (interval.endMs - interval.startMs), 0);
}

/**
 * Cuts a request down to the part of its time inside the window.
 *
 * A request's tokens are produced across the time its response ran, so one that
 * started before the window produced only some of them inside it. It keeps the
 * share of its tokens that matches the share of that time inside the window: all
 * of its tokens over only the clipped time would overstate the speed. That time
 * is the union of the intervals of the response's records, including those
 * logged before the window; a request without any interval keeps all of its
 * tokens.
 */
function clipRequestToWindow(request: SpeedRequest, window: SpeedInterval): SpeedRequest {
    const responseTime = mergeIntervals(request.intervals);
    const intervals: SpeedInterval[] = [];
    for (const interval of responseTime) {
        const startMs = Math.max(interval.startMs, window.startMs);
        const endMs = Math.min(interval.endMs, window.endMs);
        if (endMs > startMs) {
            intervals.push({ startMs, endMs });
        }
    }

    const fullMs = getIntervalsDurationMs(responseTime);
    if (fullMs === 0) {
        return { ...request, intervals };
    }

    const insideMs = getIntervalsDurationMs(intervals);
    return {
        ...request,
        inputTokens: request.inputTokens * insideMs / fullMs,
        outputTokens: request.outputTokens * insideMs / fullMs,
        intervals
    };
}

function createEmptySpeedMetrics(): SpeedMetrics {
    return {
        totalDurationMs: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        requestCount: 0
    };
}

function normalizeWindowSeconds(value: number | undefined): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return null;
    }

    const normalized = Math.trunc(value);
    return normalized > 0 ? normalized : null;
}

interface SpeedMetricCollectorState extends CollectedSpeedMetrics {
    lastUserTimestampMs: number | null;
    lastRequest: SpeedRequest | null;
    lastRequestInterval: SpeedInterval | null;
    // Scoped to this transcript so subagent collectors keep independent requests.
    requestsByMessageId: Map<string, SpeedRequest>;
}

function createSpeedMetricCollector(): SpeedMetricCollectorState {
    return {
        requests: [],
        latestTimestampMs: null,
        lastUserTimestampMs: null,
        lastRequest: null,
        lastRequestInterval: null,
        requestsByMessageId: new Map()
    };
}

function collectSpeedMetricRecord(
    state: SpeedMetricCollectorState,
    data: TranscriptLine | null,
    timestampMs: number | null,
    ignoreSidechain: boolean
): void {
    if (!data || data.isApiErrorMessage || (ignoreSidechain && data.isSidechain === true)) {
        return;
    }

    if (timestampMs !== null && (state.latestTimestampMs === null || timestampMs > state.latestTimestampMs)) {
        state.latestTimestampMs = timestampMs;
    }

    if (data.type === 'user' && timestampMs !== null) {
        state.lastUserTimestampMs = timestampMs;
        return;
    }

    if (data.type !== 'assistant' || !data.message?.usage) {
        return;
    }

    let interval: SpeedInterval | null = null;
    if (timestampMs !== null && state.lastUserTimestampMs !== null && timestampMs > state.lastUserTimestampMs) {
        interval = { startMs: state.lastUserTimestampMs, endMs: timestampMs };
    }

    const usage = parseUsageTokens(data.message.usage);
    const rawMessageId = data.message.id;
    const messageId = typeof rawMessageId === 'string' && rawMessageId.length > 0 ? rawMessageId : null;

    // One API call can be written as several entries sharing a message.id,
    // each repeating the call's input tokens. Count the call once, keeping
    // its largest output count and its latest end time.
    const previous = messageId === null ? undefined : state.requestsByMessageId.get(messageId);
    if (previous) {
        if (state.lastRequest !== previous) {
            state.lastRequestInterval = null;
        }
        previous.inputTokens = usage.input;
        previous.outputTokens = Math.max(previous.outputTokens, usage.output);
        if (timestampMs !== null) {
            previous.assistantTimestampMs = timestampMs;
        }
        if (interval) {
            const lastInterval = state.lastRequestInterval;
            if (lastInterval) {
                lastInterval.startMs = Math.min(lastInterval.startMs, interval.startMs);
                lastInterval.endMs = Math.max(lastInterval.endMs, interval.endMs);
            } else {
                // A nonconsecutive repeat must not turn the intervening idle
                // time into active processing time.
                previous.intervals.push(interval);
                state.lastRequestInterval = interval;
            }
        }
        state.lastRequest = previous;
        return;
    }

    const request: SpeedRequest = {
        inputTokens: usage.input,
        outputTokens: usage.output,
        assistantTimestampMs: timestampMs,
        intervals: interval ? [interval] : []
    };
    state.requests.push(request);
    state.lastRequest = request;
    state.lastRequestInterval = interval;
    if (messageId !== null) {
        state.requestsByMessageId.set(messageId, request);
    }
}

async function collectSpeedMetricsFromFile(filePath: string, ignoreSidechain: boolean): Promise<CollectedSpeedMetrics> {
    const state = createSpeedMetricCollector();
    for await (const line of iterateJsonlLines(filePath)) {
        const data = parseJsonlLine(line) as TranscriptLine | null;
        collectSpeedMetricRecord(state, data, parseTimestampMs(data?.timestamp), ignoreSidechain);
    }

    return state;
}

function mergeCollectedSpeedMetrics(parts: CollectedSpeedMetrics[]): CollectedSpeedMetrics {
    const requests: SpeedRequest[] = [];
    let latestTimestampMs: number | null = null;

    for (const part of parts) {
        // One push per request: spreading a long transcript's requests into a
        // single call exceeds the engine's argument limit and throws
        for (const request of part.requests) {
            requests.push(request);
        }

        if (part.latestTimestampMs !== null && (latestTimestampMs === null || part.latestTimestampMs > latestTimestampMs)) {
            latestTimestampMs = part.latestTimestampMs;
        }
    }

    return {
        requests,
        latestTimestampMs
    };
}

function buildSpeedMetrics(
    collected: CollectedSpeedMetrics,
    windowSeconds?: number
): SpeedMetrics {
    const normalizedWindowSeconds = normalizeWindowSeconds(windowSeconds);
    const windowBounds = normalizedWindowSeconds !== null && collected.latestTimestampMs !== null
        ? {
            startMs: collected.latestTimestampMs - (normalizedWindowSeconds * 1000),
            endMs: collected.latestTimestampMs
        }
        : null;
    if (normalizedWindowSeconds !== null && windowBounds === null) {
        return createEmptySpeedMetrics();
    }

    const selectedRequests = windowBounds
        ? collected.requests.filter(request => request.assistantTimestampMs !== null
            && request.assistantTimestampMs >= windowBounds.startMs
            && request.assistantTimestampMs <= windowBounds.endMs
        ).map(request => clipRequestToWindow(request, windowBounds))
        : collected.requests;

    let inputTokens = 0;
    let outputTokens = 0;
    const intervals: SpeedInterval[] = [];

    for (const request of selectedRequests) {
        inputTokens += request.inputTokens;
        outputTokens += request.outputTokens;

        for (const interval of request.intervals) {
            intervals.push(interval);
        }
    }

    const mergedIntervals = mergeIntervals(intervals);
    const totalDurationMs = getIntervalsDurationMs(mergedIntervals);

    return {
        totalDurationMs,
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
        requestCount: selectedRequests.length
    };
}

function buildEmptyWindowedMetrics(windowSeconds: number[]): Record<string, SpeedMetrics> {
    const windowed: Record<string, SpeedMetrics> = {};
    for (const window of windowSeconds) {
        windowed[window.toString()] = createEmptySpeedMetrics();
    }
    return windowed;
}

function buildSpeedMetricsCollection(collected: CollectedSpeedMetrics[], windowSeconds: number[]): SpeedMetricsCollection {
    const combined = mergeCollectedSpeedMetrics(collected);
    const windowed: Record<string, SpeedMetrics> = {};
    for (const window of windowSeconds) {
        windowed[window.toString()] = buildSpeedMetrics(combined, window);
    }

    return {
        sessionAverage: buildSpeedMetrics(combined),
        windowed
    };
}

function formatSessionDuration(firstTimestampMs: number | null, lastTimestampMs: number | null): string | null {
    if (firstTimestampMs === null || lastTimestampMs === null) {
        return null;
    }

    const totalMinutes = Math.floor((lastTimestampMs - firstTimestampMs) / (1000 * 60));
    if (totalMinutes < 1) {
        return '<1m';
    }

    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (hours === 0) {
        return `${minutes}m`;
    }
    if (minutes === 0) {
        return `${hours}hr`;
    }
    return `${hours}hr ${minutes}m`;
}

function normalizeSpeedWindows(windowSeconds: number[] | undefined): number[] {
    return Array.from(
        new Set(
            (windowSeconds ?? [])
                .map(window => normalizeWindowSeconds(window))
                .filter((window): window is number => window !== null)
        )
    );
}

function createEmptyScanResult(options: TranscriptScanOptions, speedWindows: number[]): TranscriptScanResult {
    return {
        tokenMetrics: options.includeTokenMetrics ? createEmptyTokenMetrics() : null,
        sessionDuration: null,
        speedMetricsCollection: options.includeSpeedMetrics
            ? {
                sessionAverage: createEmptySpeedMetrics(),
                windowed: buildEmptyWindowedMetrics(speedWindows)
            }
            : null,
        compactionData: options.includeCompactionStats ? createCompactionStats() : null,
        thinkingEffort: undefined,
        sessionName: null
    };
}

function serializeTokenMetricState(state: TokenMetricState): SerializedTokenMetricState {
    return {
        metrics: { ...state.metrics },
        hasStopReasonField: state.hasStopReasonField,
        countedOutputByMessageId: Array.from(state.countedOutputByMessageId.entries()),
        lastUsageEntry: state.lastUsageEntry,
        sawCompactBoundary: state.sawCompactBoundary,
        boundaryAfterLastUsage: state.boundaryAfterLastUsage,
        lastCompactBoundaryPostTokens: state.lastCompactBoundaryPostTokens
    };
}

function deserializeTokenMetricState(serialized: SerializedTokenMetricState): TokenMetricState {
    return {
        metrics: { ...serialized.metrics },
        hasStopReasonField: serialized.hasStopReasonField,
        countedOutputByMessageId: new Map(serialized.countedOutputByMessageId),
        lastUsageEntry: serialized.lastUsageEntry,
        sawCompactBoundary: serialized.sawCompactBoundary,
        boundaryAfterLastUsage: serialized.boundaryAfterLastUsage,
        lastCompactBoundaryPostTokens: serialized.lastCompactBoundaryPostTokens
    };
}

function lineMayMatchFastFilter(line: string, options: TranscriptScanOptions): boolean {
    if (options.includeSessionDuration || options.includeSpeedMetrics || options.includeThinkingEffort) {
        return true;
    }
    if (options.includeTokenMetrics && (line.includes('"usage"') || line.includes('compact_boundary'))) {
        return true;
    }
    if (options.includeCompactionStats && (line.includes('compact_boundary') || line.includes('compactMetadata'))) {
        return true;
    }
    if (options.includeSessionName && (line.includes('custom-title') || line.includes('ai-title'))) {
        return true;
    }
    return false;
}

function buildTranscriptOptionsKey(options: TranscriptScanOptions): string {
    return [
        options.includeTokenMetrics ? '1' : '0',
        options.includeSessionDuration ? '1' : '0',
        options.includeCompactionStats ? '1' : '0',
        options.includeThinkingEffort ? '1' : '0',
        options.includeSessionName ? '1' : '0'
    ].join(':');
}

async function scanTranscript(transcriptPath: string, options: TranscriptScanOptions): Promise<TranscriptScanResult> {
    const speedWindows = normalizeSpeedWindows(options.speedWindowSeconds);
    const emptyResult = createEmptyScanResult(options, speedWindows);
    if (!fs.existsSync(transcriptPath)) {
        return emptyResult;
    }

    let tokenState = options.includeTokenMetrics ? createTokenMetricState() : null;
    const speedState = options.includeSpeedMetrics ? createSpeedMetricCollector() : null;
    let compactionData = options.includeCompactionStats ? createCompactionStats() : null;
    const referencedAgentIds = options.includeSpeedMetrics && options.includeSubagents
        ? new Set<string>()
        : null;
    let firstTimestampMs: number | null = null;
    let lastTimestampMs: number | null = null;
    let thinkingEffort: ResolvedThinkingEffort | undefined;
    let sessionName: string | null = null;
    let automaticTitle: string | null = null;

    const processLine = (line: string): void => {
        if (!lineMayMatchFastFilter(line, options)) {
            return;
        }
        const data = parseJsonlLine(line) as TranscriptLine | null;
        const needsTimestamp = options.includeSessionDuration === true
            || speedState !== null
            || Boolean(data?.message?.usage);
        const timestampMs = needsTimestamp ? parseTimestampMs(data?.timestamp) : null;

        if (tokenState) {
            collectTokenMetricRecord(tokenState, data, timestampMs);
        }
        if (options.includeSessionDuration && timestampMs !== null) {
            firstTimestampMs ??= timestampMs;
            lastTimestampMs = timestampMs;
        }
        if (speedState) {
            collectSpeedMetricRecord(speedState, data, timestampMs, true);
        }
        if (referencedAgentIds) {
            collectAgentIds(data, referencedAgentIds);
        }
        if (compactionData) {
            accumulateCompactionStats(compactionData, data);
        }
        if (options.includeThinkingEffort) {
            const update = getThinkingEffortUpdate(data);
            if (update) {
                thinkingEffort = update.effort;
            }
        }
        if (options.includeSessionName) {
            sessionName = getSessionNameFromRecord(data) ?? sessionName;
            automaticTitle = getSessionNameFromRecord(data, 'ai-title') ?? automaticTitle;
        }
    };

    try {
        if (!speedState) {
            // Fast synchronous + incremental byte-offset cached path
            const optionsKey = buildTranscriptOptionsKey(options);
            const fd = fs.openSync(transcriptPath, 'r');
            try {
                const stat = fs.fstatSync(fd);
                let startOffset = 0;
                const cached = readTranscriptCache(transcriptPath, optionsKey, fd, stat);
                if (cached) {
                    tokenState = cached.tokenState ? deserializeTokenMetricState(cached.tokenState) : null;
                    firstTimestampMs = cached.firstTimestampMs;
                    lastTimestampMs = cached.lastTimestampMs;
                    compactionData = cached.compactionData ? { ...cached.compactionData } : null;
                    thinkingEffort = cached.thinkingEffort;
                    sessionName = cached.sessionName;
                    automaticTitle = cached.automaticTitle;
                    startOffset = cached.byteOffset;
                }

                if (stat.size > startOffset) {
                    const { lastCompleteOffset, endOffset } = scanJsonlLinesFromOffsetSync(
                        fd,
                        startOffset,
                        (line) => { processLine(line); }
                    );

                    // Persist cache when all scanned bytes ended on a complete newline boundary
                    if (lastCompleteOffset >= MIN_CACHEABLE_TRANSCRIPT_BYTES
                        && lastCompleteOffset === endOffset
                        && lastCompleteOffset > startOffset) {
                        const { headHash, tailHash } = computeTranscriptFingerprints(fd, lastCompleteOffset);
                        writeTranscriptCache(transcriptPath, optionsKey, {
                            ino: stat.ino,
                            byteOffset: lastCompleteOffset,
                            fileSize: stat.size,
                            headHash,
                            tailHash,
                            tokenState: tokenState ? serializeTokenMetricState(tokenState) : null,
                            firstTimestampMs,
                            lastTimestampMs,
                            compactionData,
                            thinkingEffort,
                            sessionName,
                            automaticTitle
                        });
                    }
                }
            } finally {
                fs.closeSync(fd);
            }
        } else {
            for await (const line of iterateJsonlLines(transcriptPath)) {
                processLine(line);
            }
        }

        let speedMetricsCollection: SpeedMetricsCollection | null = null;
        if (speedState) {
            const collected: CollectedSpeedMetrics[] = [speedState];
            if (referencedAgentIds) {
                const subagentPaths = getSubagentTranscriptPaths(transcriptPath, referencedAgentIds);
                const subagentMetrics = await Promise.all(subagentPaths.map(async (subagentPath) => {
                    try {
                        return await collectSpeedMetricsFromFile(subagentPath, false);
                    } catch {
                        return null;
                    }
                }));
                for (const metrics of subagentMetrics) {
                    if (metrics) {
                        collected.push(metrics);
                    }
                }
            }
            speedMetricsCollection = buildSpeedMetricsCollection(collected, speedWindows);
        }

        return {
            tokenMetrics: tokenState ? finishTokenMetrics(tokenState) : null,
            sessionDuration: options.includeSessionDuration
                ? formatSessionDuration(firstTimestampMs, lastTimestampMs)
                : null,
            speedMetricsCollection,
            compactionData,
            thinkingEffort,
            sessionName: sessionName ?? automaticTitle
        };
    } catch {
        return emptyResult;
    }
}

function getSubagentTranscriptPaths(transcriptPath: string, referencedAgentIds: Set<string>): string[] {
    if (referencedAgentIds.size === 0) {
        return [];
    }

    const transcriptDir = path.dirname(transcriptPath);
    const transcriptStem = path.parse(transcriptPath).name;
    const candidateDirs = [
        path.join(transcriptDir, 'subagents'),
        path.join(transcriptDir, transcriptStem, 'subagents')
    ];
    const seenPaths = new Set<string>();
    const matchedPaths: string[] = [];

    for (const subagentsDir of candidateDirs) {
        if (!fs.existsSync(subagentsDir)) {
            continue;
        }

        try {
            const dirEntries = fs.readdirSync(subagentsDir, { withFileTypes: true });
            for (const entry of dirEntries) {
                if (!entry.isFile()) {
                    continue;
                }

                const match = /^agent-(.+)\.jsonl$/.exec(entry.name);
                if (!match?.[1]) {
                    continue;
                }

                if (!referencedAgentIds.has(match[1])) {
                    continue;
                }

                const fullPath = path.join(subagentsDir, entry.name);
                if (seenPaths.has(fullPath)) {
                    continue;
                }

                seenPaths.add(fullPath);
                matchedPaths.push(fullPath);
            }
        } catch {
            continue;
        }
    }

    return matchedPaths;
}

export async function getTranscriptAnalysis(
    transcriptPath: string,
    options: TranscriptAnalysisOptions = {}
): Promise<TranscriptAnalysis> {
    const result = await scanTranscript(transcriptPath, {
        ...options,
        includeTokenMetrics: options.includeTokenMetrics ?? true
    });

    return {
        tokenMetrics: result.tokenMetrics ?? createEmptyTokenMetrics(),
        sessionDuration: result.sessionDuration,
        speedMetricsCollection: result.speedMetricsCollection,
        compactionData: result.compactionData,
        thinkingEffort: result.thinkingEffort,
        sessionName: result.sessionName
    };
}
