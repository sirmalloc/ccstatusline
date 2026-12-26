import * as fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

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
    iterateJsonlLinesInRange,
    parseJsonlLine
} from './jsonl-lines';
import {
    getThinkingEffortUpdate,
    type ResolvedThinkingEffort
} from './jsonl-metadata';
import { getSessionNameFromRecord } from './jsonl-session';
import {
    readTranscriptScanCheckpoint,
    writeTranscriptScanCheckpoint
} from './transcript-scan-cache';

export interface SpeedMetricsCollection {
    sessionAverage: SpeedMetrics;
    windowed: Record<string, SpeedMetrics>;
}

export interface TranscriptAnalysisOptions {
    includeSessionDuration?: boolean;
    includeSpeedMetrics?: boolean;
    includeSubagents?: boolean;
    speedWindowSeconds?: number[];
    includeCompactionStats?: boolean;
    includeThinkingEffort?: boolean;
    includeSessionName?: boolean;
    /**
     * Where to keep a checkpoint of the scan, so the next render reads only
     * the records appended since. Without it every render reads the whole
     * transcript. Speed metrics are still read in full.
     */
    scanCacheDir?: string;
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

/** What a scan collects from each record, apart from speed metrics. */
interface RecordCollection {
    tokens: boolean;
    sessionDuration: boolean;
    compaction: boolean;
    thinkingEffort: boolean;
    sessionName: boolean;
}

/**
 * A checkpoint holds every part, whatever the render that saved it needed:
 * the next render may need more, and the parts cost little next to parsing.
 */
const COLLECT_EVERY_RECORD_PART: RecordCollection = {
    tokens: true,
    sessionDuration: true,
    compaction: true,
    thinkingEffort: true,
    sessionName: true
};

interface TranscriptRecordState {
    token: TokenMetricState;
    firstTimestampMs: number | null;
    lastTimestampMs: number | null;
    compaction: CompactionData;
    thinkingEffort: ResolvedThinkingEffort | undefined;
    sessionName: string | null;
    automaticTitle: string | null;
}

function createTranscriptRecordState(): TranscriptRecordState {
    return {
        token: createTokenMetricState(),
        firstTimestampMs: null,
        lastTimestampMs: null,
        compaction: createCompactionStats(),
        thinkingEffort: undefined,
        sessionName: null,
        automaticTitle: null
    };
}

function collectTranscriptRecord(
    state: TranscriptRecordState,
    data: TranscriptLine | null,
    timestampMs: number | null,
    collect: RecordCollection
): void {
    if (collect.tokens) {
        collectTokenMetricRecord(state.token, data, timestampMs);
    }
    if (collect.sessionDuration && timestampMs !== null) {
        state.firstTimestampMs ??= timestampMs;
        state.lastTimestampMs = timestampMs;
    }
    if (collect.compaction) {
        accumulateCompactionStats(state.compaction, data);
    }
    if (collect.thinkingEffort) {
        const update = getThinkingEffortUpdate(data);
        if (update) {
            state.thinkingEffort = update.effort;
        }
    }
    if (collect.sessionName) {
        state.sessionName = getSessionNameFromRecord(data) ?? state.sessionName;
        state.automaticTitle = getSessionNameFromRecord(data, 'ai-title') ?? state.automaticTitle;
    }
}

/** Finishes the token totals in place, so save a state before building a result from it. */
function buildRecordScanResult(state: TranscriptRecordState, options: TranscriptScanOptions): TranscriptScanResult {
    return {
        tokenMetrics: options.includeTokenMetrics ? finishTokenMetrics(state.token) : null,
        sessionDuration: options.includeSessionDuration
            ? formatSessionDuration(state.firstTimestampMs, state.lastTimestampMs)
            : null,
        speedMetricsCollection: null,
        compactionData: options.includeCompactionStats ? state.compaction : null,
        thinkingEffort: options.includeThinkingEffort ? state.thinkingEffort : undefined,
        sessionName: options.includeSessionName ? (state.sessionName ?? state.automaticTitle) : null
    };
}

const SavedUsageTokensSchema = z.object({
    input: z.number(),
    output: z.number(),
    creation: z.number(),
    read: z.number()
});

const SavedRecordStateSchema = z.object({
    token: z.object({
        metrics: z.object({
            inputTokens: z.number(),
            outputTokens: z.number(),
            cacheReadTokens: z.number(),
            cacheCreationTokens: z.number(),
            mostRecentMainChainUsage: SavedUsageTokensSchema.nullable(),
            mostRecentTimestampMs: z.number().nullable(),
            mostRecentPostCompactionUsage: SavedUsageTokensSchema.nullable(),
            mostRecentPostCompactionTimestampMs: z.number().nullable()
        }),
        hasStopReasonField: z.boolean(),
        countedOutputByMessageId: z.array(z.tuple([z.string(), z.number()])),
        lastUsageEntry: z.object({
            usage: SavedUsageTokensSchema,
            stopReason: z.string().nullable().optional(),
            timestampMs: z.number().nullable(),
            isMainChain: z.boolean(),
            messageId: z.string().nullable()
        }).nullable(),
        sawCompactBoundary: z.boolean(),
        boundaryAfterLastUsage: z.boolean(),
        lastCompactBoundaryPostTokens: z.number().nullable()
    }),
    firstTimestampMs: z.number().nullable(),
    lastTimestampMs: z.number().nullable(),
    compaction: z.object({
        count: z.number(),
        byTrigger: z.object({
            auto: z.number(),
            manual: z.number(),
            unknown: z.number()
        }),
        tokensReclaimed: z.number()
    }),
    thinkingEffort: z.object({
        value: z.string(),
        known: z.boolean()
    }).nullable(),
    sessionName: z.string().nullable(),
    automaticTitle: z.string().nullable()
});

type SavedRecordState = z.infer<typeof SavedRecordStateSchema>;

function saveTranscriptRecordState(state: TranscriptRecordState): SavedRecordState {
    const { token } = state;
    return {
        token: {
            metrics: { ...token.metrics },
            hasStopReasonField: token.hasStopReasonField,
            countedOutputByMessageId: Array.from(token.countedOutputByMessageId),
            lastUsageEntry: token.lastUsageEntry,
            sawCompactBoundary: token.sawCompactBoundary,
            boundaryAfterLastUsage: token.boundaryAfterLastUsage,
            lastCompactBoundaryPostTokens: token.lastCompactBoundaryPostTokens
        },
        firstTimestampMs: state.firstTimestampMs,
        lastTimestampMs: state.lastTimestampMs,
        compaction: {
            ...state.compaction,
            byTrigger: { ...state.compaction.byTrigger }
        },
        thinkingEffort: state.thinkingEffort ?? null,
        sessionName: state.sessionName,
        automaticTitle: state.automaticTitle
    };
}

/** The state a checkpoint saved, or null when it doesn't have this build's shape. */
function restoreTranscriptRecordState(saved: unknown): TranscriptRecordState | null {
    const parsed = SavedRecordStateSchema.safeParse(saved);
    if (!parsed.success) {
        return null;
    }

    const { token, thinkingEffort, ...rest } = parsed.data;
    const { lastUsageEntry } = token;
    return {
        ...rest,
        token: {
            ...token,
            countedOutputByMessageId: new Map(token.countedOutputByMessageId),
            lastUsageEntry: lastUsageEntry
                ? { ...lastUsageEntry, stopReason: lastUsageEntry.stopReason }
                : null
        },
        thinkingEffort: thinkingEffort ?? undefined
    };
}

/**
 * Scan only the records appended since the last render's checkpoint, then
 * save a new one. The result matches a scan of the whole file: a checkpoint is
 * used only when the bytes before its offset are still the ones it was built
 * from, and otherwise the scan starts from the first byte.
 */
async function scanTranscriptFromCheckpoint(
    transcriptPath: string,
    options: TranscriptScanOptions,
    cacheDir: string
): Promise<TranscriptScanResult> {
    let fd: number | null = null;
    try {
        fd = fs.openSync(transcriptPath, 'r');
        const stat = fs.fstatSync(fd, { bigint: true });
        if (!stat.isFile()) {
            return createEmptyScanResult(options, []);
        }

        const checkpoint = readTranscriptScanCheckpoint(cacheDir, transcriptPath, fd, stat);
        const resumed = checkpoint ? restoreTranscriptRecordState(checkpoint.state) : null;
        let state = resumed ?? createTranscriptRecordState();
        const startOffset = resumed && checkpoint ? checkpoint.offset : 0;
        let offset = startOffset;
        let unfinishedLine: string | null = null;

        for await (const { line, endOffset } of iterateJsonlLinesInRange(fd, startOffset, Number(stat.size))) {
            if (endOffset === null) {
                unfinishedLine = line;
                break;
            }

            const data = parseJsonlLine(line) as TranscriptLine | null;
            collectTranscriptRecord(state, data, parseTimestampMs(data?.timestamp), COLLECT_EVERY_RECORD_PART);
            offset = endOffset;
        }

        const saved = saveTranscriptRecordState(state);
        if (!resumed || offset !== startOffset) {
            writeTranscriptScanCheckpoint(cacheDir, transcriptPath, fd, stat, { offset, state: saved });
        }

        // A whole-file scan counts a last line that has no LF yet when it
        // parses, so count it too, but only in a copy: the rest of the line
        // may still be on its way, and the next render reads it again.
        if (unfinishedLine !== null) {
            const data = parseJsonlLine(unfinishedLine) as TranscriptLine | null;
            const copy = data === null
                ? null
                : restoreTranscriptRecordState(JSON.parse(JSON.stringify(saved)));
            if (copy) {
                collectTranscriptRecord(copy, data, parseTimestampMs(data?.timestamp), COLLECT_EVERY_RECORD_PART);
                state = copy;
            }
        }

        return buildRecordScanResult(state, options);
    } catch {
        return createEmptyScanResult(options, []);
    } finally {
        if (fd !== null) {
            try {
                fs.closeSync(fd);
            } catch {
                // Already closed; nothing else holds it.
            }
        }
    }
}

async function scanTranscript(transcriptPath: string, options: TranscriptScanOptions): Promise<TranscriptScanResult> {
    if (options.scanCacheDir !== undefined && !options.includeSpeedMetrics) {
        return scanTranscriptFromCheckpoint(transcriptPath, options, options.scanCacheDir);
    }

    const speedWindows = normalizeSpeedWindows(options.speedWindowSeconds);
    const emptyResult = createEmptyScanResult(options, speedWindows);
    if (!fs.existsSync(transcriptPath)) {
        return emptyResult;
    }

    const collect: RecordCollection = {
        tokens: options.includeTokenMetrics === true,
        sessionDuration: options.includeSessionDuration === true,
        compaction: options.includeCompactionStats === true,
        thinkingEffort: options.includeThinkingEffort === true,
        sessionName: options.includeSessionName === true
    };
    const recordState = createTranscriptRecordState();
    const speedState = options.includeSpeedMetrics ? createSpeedMetricCollector() : null;
    const referencedAgentIds = options.includeSpeedMetrics && options.includeSubagents
        ? new Set<string>()
        : null;

    try {
        for await (const line of iterateJsonlLines(transcriptPath)) {
            const data = parseJsonlLine(line) as TranscriptLine | null;
            const needsTimestamp = collect.sessionDuration
                || speedState !== null
                || Boolean(data?.message?.usage);
            const timestampMs = needsTimestamp ? parseTimestampMs(data?.timestamp) : null;

            collectTranscriptRecord(recordState, data, timestampMs, collect);
            if (speedState) {
                collectSpeedMetricRecord(speedState, data, timestampMs, true);
            }
            if (referencedAgentIds) {
                collectAgentIds(data, referencedAgentIds);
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
            ...buildRecordScanResult(recordState, options),
            speedMetricsCollection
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
        includeTokenMetrics: true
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
