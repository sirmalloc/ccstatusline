import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { CompactionData } from '../types/RenderContext';

import type { UsageTokens } from './context-window';
import type { ResolvedThinkingEffort } from './jsonl-metadata';

const TRANSCRIPT_CACHE_VERSION = 1;
const FINGERPRINT_BYTES = 256;
// Only persist cache files for transcripts large enough that caching saves real I/O & CPU
export const MIN_CACHEABLE_TRANSCRIPT_BYTES = 16 * 1024;

export interface SerializedTokenMetricEntry {
    usage: UsageTokens;
    stopReason: string | null | undefined;
    timestampMs: number | null;
    isMainChain: boolean;
    messageId: string | null;
}

export interface SerializedTokenMetricState {
    metrics: {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        cacheCreationTokens: number;
        mostRecentMainChainUsage: UsageTokens | null;
        mostRecentTimestampMs: number | null;
        mostRecentPostCompactionUsage: UsageTokens | null;
        mostRecentPostCompactionTimestampMs: number | null;
    };
    hasStopReasonField: boolean;
    countedOutputByMessageId: [string, number][];
    lastUsageEntry: SerializedTokenMetricEntry | null;
    sawCompactBoundary: boolean;
    boundaryAfterLastUsage: boolean;
    lastCompactBoundaryPostTokens: number | null;
}

export interface TranscriptCachePayload {
    version: number;
    optionsKey: string;
    ino: number;
    byteOffset: number;
    fileSize: number;
    headHash: string;
    tailHash: string;
    tokenState: SerializedTokenMetricState | null;
    firstTimestampMs: number | null;
    lastTimestampMs: number | null;
    compactionData: CompactionData | null;
    thinkingEffort: ResolvedThinkingEffort | undefined;
    sessionName: string | null;
    automaticTitle: string | null;
}

function getTranscriptCacheDir(): string {
    const base = process.env.XDG_CACHE_HOME && path.isAbsolute(process.env.XDG_CACHE_HOME)
        ? process.env.XDG_CACHE_HOME
        : path.join(os.homedir(), '.cache');
    return path.join(base, 'ccstatusline', 'transcript-cache');
}

function getTranscriptCachePath(transcriptPath: string, optionsKey: string): string {
    const keyHash = createHash('sha256')
        .update(`${path.resolve(transcriptPath)}\0${optionsKey}`)
        .digest('hex')
        .slice(0, 20);
    return path.join(getTranscriptCacheDir(), `transcript-${keyHash}.json`);
}

export function computeSliceHash(fd: number, offset: number, length: number): string {
    if (length <= 0) {
        return '';
    }
    const buf = Buffer.allocUnsafe(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, offset);
    return createHash('sha256').update(buf.subarray(0, bytesRead)).digest('hex').slice(0, 16);
}

export function computeTranscriptFingerprints(fd: number, byteOffset: number): { headHash: string; tailHash: string } {
    const headLen = Math.min(FINGERPRINT_BYTES, byteOffset);
    const tailLen = Math.min(FINGERPRINT_BYTES, byteOffset);
    const tailOffset = Math.max(0, byteOffset - tailLen);
    return {
        headHash: computeSliceHash(fd, 0, headLen),
        tailHash: computeSliceHash(fd, tailOffset, tailLen)
    };
}

export function readTranscriptCache(
    transcriptPath: string,
    optionsKey: string,
    fd: number,
    stat: fs.Stats
): TranscriptCachePayload | null {
    if (stat.size < MIN_CACHEABLE_TRANSCRIPT_BYTES) {
        return null;
    }

    try {
        const cachePath = getTranscriptCachePath(transcriptPath, optionsKey);
        if (!fs.existsSync(cachePath)) {
            return null;
        }
        const raw = fs.readFileSync(cachePath, 'utf-8');
        const parsed = JSON.parse(raw) as Partial<TranscriptCachePayload>;
        if (parsed.version !== TRANSCRIPT_CACHE_VERSION
            || parsed.optionsKey !== optionsKey
            || typeof parsed.ino !== 'number'
            || typeof parsed.byteOffset !== 'number'
            || typeof parsed.fileSize !== 'number'
            || typeof parsed.headHash !== 'string'
            || typeof parsed.tailHash !== 'string') {
            return null;
        }

        // File must be same inode and at least as large as the cached complete offset
        if (parsed.ino !== stat.ino || stat.size < parsed.byteOffset || parsed.byteOffset <= 0) {
            return null;
        }

        // Verify prefix integrity via head + tail hashes at cached byteOffset
        const { headHash, tailHash } = computeTranscriptFingerprints(fd, parsed.byteOffset);
        if (headHash !== parsed.headHash || tailHash !== parsed.tailHash) {
            return null;
        }

        return parsed as TranscriptCachePayload;
    } catch {
        return null;
    }
}

export function writeTranscriptCache(
    transcriptPath: string,
    optionsKey: string,
    payload: Omit<TranscriptCachePayload, 'version' | 'optionsKey'>
): void {
    if (payload.byteOffset < MIN_CACHEABLE_TRANSCRIPT_BYTES) {
        return;
    }

    try {
        const cachePath = getTranscriptCachePath(transcriptPath, optionsKey);
        const cacheDir = path.dirname(cachePath);
        if (!fs.existsSync(cacheDir)) {
            fs.mkdirSync(cacheDir, { recursive: true });
        }
        const full: TranscriptCachePayload = {
            version: TRANSCRIPT_CACHE_VERSION,
            optionsKey,
            ...payload
        };
        const tempPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tempPath, JSON.stringify(full), 'utf-8');
        fs.renameSync(tempPath, cachePath);
    } catch {
        // Non-fatal: cache write failure simply falls back to direct scan next time
    }
}
