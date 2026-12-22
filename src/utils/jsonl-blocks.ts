import * as fs from 'node:fs';
import * as path from 'node:path';

import type { BlockMetrics } from '../types';

import { getClaudeConfigDir } from './claude-settings';
import {
    iterateJsonlLinesSync,
    parseJsonlLine
} from './jsonl-lines';

const statSync = fs.statSync;

/**
 * Recursively collects all `.jsonl` files under `<rootDir>/projects` without
 * external globbing dependencies.
 */
function findProjectJsonlFiles(rootDir: string): string[] {
    const projectsDir = path.join(rootDir, 'projects');
    const results: string[] = [];
    const stack: string[] = [projectsDir];

    while (stack.length > 0) {
        const currentDir = stack.pop();
        if (!currentDir) {
            continue;
        }

        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(currentDir, { withFileTypes: true });
        } catch {
            continue;
        }

        for (const entry of entries) {
            const fullPath = path.join(currentDir, entry.name);
            if (entry.isDirectory()) {
                stack.push(fullPath);
            } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
                results.push(fullPath);
            } else if (entry.isSymbolicLink()) {
                try {
                    const stats = statSync(fullPath);
                    if (stats.isDirectory()) {
                        stack.push(fullPath);
                    } else if (stats.isFile() && entry.name.endsWith('.jsonl')) {
                        results.push(fullPath);
                    }
                } catch {
                    // Ignore broken symlinks
                }
            }
        }
    }

    return results;
}

/**
 * Gets block metrics for the current 5-hour block from JSONL files
 */
export function getBlockMetrics(): BlockMetrics | null {
    const claudeDir: string | null = getClaudeConfigDir();

    if (!claudeDir)
        return null;

    try {
        return findMostRecentBlockStartTime(claudeDir);
    } catch {
        return null;
    }
}

/**
 * Efficiently finds the most recent 5-hour block start time from JSONL files
 * Uses file modification times as hints to avoid unnecessary reads
 */
function findMostRecentBlockStartTime(
    rootDir: string,
    sessionDurationHours = 5
): BlockMetrics | null {
    const sessionDurationMs = sessionDurationHours * 60 * 60 * 1000;
    const nowMs = Date.now();

    // Step 1: Find all JSONL files with their modification times
    const files = findProjectJsonlFiles(rootDir);

    if (files.length === 0)
        return null;

    // Step 2: Get file stats and sort by modification time (most recent first)
    const filesWithStats = files.map((file) => {
        const stats = statSync(file);
        return { file, mtimeMs: stats.mtimeMs };
    });

    filesWithStats.sort((a, b) => b.mtimeMs - a.mtimeMs);

    // Step 3: Progressive lookback - start small and expand if needed
    // Start with 2x session duration (10 hours), expand to 48 hours if needed
    const lookbackChunks = [
        10,  // 2x session duration - catches most cases
        20,  // 4x session duration - catches longer sessions
        48   // Maximum lookback for marathon sessions
    ];

    let timestamps: number[] = [];
    let mostRecentTimestampMs: number | null = null;
    let continuousWorkStartMs: number | null = null;
    let foundSessionGap = false;

    // Cache parsed timestamps per file across progressive lookback iterations
    const parsedFileTimestamps = new Map<string, number[]>();

    for (const lookbackHours of lookbackChunks) {
        const cutoffTimeMs = nowMs - lookbackHours * 60 * 60 * 1000;
        timestamps = [];

        // Collect timestamps for this lookback period
        for (const { file, mtimeMs } of filesWithStats) {
            if (mtimeMs < cutoffTimeMs) {
                break;
            }
            let fileTimestamps = parsedFileTimestamps.get(file);
            if (!fileTimestamps) {
                fileTimestamps = getAllTimestampsFromFile(file);
                parsedFileTimestamps.set(file, fileTimestamps);
            }
            // One push per timestamp: spreading a long transcript's timestamps
            // into a single call exceeds the engine's argument limit and throws
            for (const timestampMs of fileTimestamps) {
                timestamps.push(timestampMs);
            }
        }

        if (timestamps.length === 0) {
            continue; // Try next chunk
        }

        // Sort timestamps (most recent first)
        timestamps.sort((a, b) => b - a);

        // Get most recent timestamp (only set once)
        if (mostRecentTimestampMs === null && timestamps[0] !== undefined) {
            mostRecentTimestampMs = timestamps[0];

            // Check if the most recent activity is within the current session period
            const timeSinceLastActivity = nowMs - mostRecentTimestampMs;
            if (timeSinceLastActivity > sessionDurationMs) {
                // No activity within the current session period
                return null;
            }
        }

        // Look for a session gap in this chunk
        const isLastChunk = lookbackHours === lookbackChunks[lookbackChunks.length - 1];
        continuousWorkStartMs = mostRecentTimestampMs;
        for (let i = 1; i < timestamps.length; i++) {
            const currentTimestamp = timestamps[i];
            const previousTimestamp = timestamps[i - 1];

            if (currentTimestamp === undefined || previousTimestamp === undefined)
                continue;

            const gap = previousTimestamp - currentTimestamp;

            if (gap >= sessionDurationMs) {
                // Transcripts last written before the cutoff weren't read, and
                // their rows could fill the part of this gap before it. Unless the
                // part after the cutoff spans a session by itself, look further back
                foundSessionGap = isLastChunk
                    || previousTimestamp - cutoffTimeMs >= sessionDurationMs;
                break;
            }

            continuousWorkStartMs = currentTimestamp;
        }

        // If we found a gap, we're done
        if (foundSessionGap) {
            break;
        }

        // If this was our last chunk, use what we have
        if (isLastChunk) {
            break;
        }
    }

    if (mostRecentTimestampMs === null || continuousWorkStartMs === null) {
        return null;
    }

    // Build actual blocks from timestamps going forward
    const blocks: { startMs: number; endMs: number }[] = [];
    // timestamps is already sorted descending; iterate backwards for ascending order
    let currentBlockStartMs: number | null = null;
    let currentBlockEndMs: number | null = null;

    for (let i = timestamps.length - 1; i >= 0; i--) {
        const timestampMs = timestamps[i];
        if (timestampMs === undefined || timestampMs < continuousWorkStartMs)
            continue;

        if (currentBlockStartMs === null || (currentBlockEndMs !== null && timestampMs > currentBlockEndMs)) {
            // Start new block
            currentBlockStartMs = floorToHourMs(timestampMs);
            currentBlockEndMs = currentBlockStartMs + sessionDurationMs;
            blocks.push({ startMs: currentBlockStartMs, endMs: currentBlockEndMs });
        }
    }

    // Find current block
    for (const block of blocks) {
        if (nowMs >= block.startMs && nowMs <= block.endMs) {
            // Verify we have activity in this block
            const hasActivity = timestamps.some(t => t >= block.startMs && t <= block.endMs);

            if (hasActivity) {
                return {
                    startTime: new Date(block.startMs),
                    lastActivity: new Date(mostRecentTimestampMs)
                };
            }
        }
    }

    return null;
}

interface TranscriptRow {
    timestamp?: string;
    isSidechain?: boolean;
    isApiErrorMessage?: boolean;
    message?: { usage?: { input_tokens?: number; output_tokens?: number } };
}

/**
 * Gets all activity timestamps (epoch ms) from a JSONL file
 */
function getAllTimestampsFromFile(filePath: string): number[] {
    const timestamps: number[] = [];
    try {
        for (const line of iterateJsonlLinesSync(filePath)) {
            // Fast pre-filter: rows without token usage are never block activity
            if (!line.includes('"usage"')) {
                continue;
            }

            const json = parseJsonlLine(line) as TranscriptRow | null;
            if (!json) {
                continue;
            }

            const timestampMs = getActivityTimestampMs(json);
            if (timestampMs !== null)
                timestamps.push(timestampMs);
        }

        return timestamps;
    } catch {
        return [];
    }
}

/**
 * Gets when a transcript row was served (epoch ms), or null when the row isn't block activity
 */
function getActivityTimestampMs(json: TranscriptRow): number | null {
    // Only treat entries with real token usage as block activity
    const usage = json.message?.usage;
    if (!usage)
        return null;

    const hasInputTokens = typeof usage.input_tokens === 'number';
    const hasOutputTokens = typeof usage.output_tokens === 'number';
    if (!hasInputTokens || !hasOutputTokens)
        return null;

    if (json.isSidechain === true)
        return null;

    // Claude Code logs a rejected request (a usage limit, an expired
    // login, an outage) as a row with all-zero usage; nothing was served
    if (json.isApiErrorMessage === true)
        return null;

    const timestamp = json.timestamp;
    if (typeof timestamp !== 'string')
        return null;

    const timestampMs = Date.parse(timestamp);
    return Number.isNaN(timestampMs) ? null : timestampMs;
}

/**
 * Floors an epoch ms timestamp to the beginning of the UTC hour (matching existing logic)
 */
function floorToHourMs(timestampMs: number): number {
    const floored = new Date(timestampMs);
    floored.setUTCMinutes(0, 0, 0);
    return floored.getTime();
}
