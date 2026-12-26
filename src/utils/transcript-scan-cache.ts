import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getPackageVersion } from './terminal';

/**
 * Bump when the saved scan state changes shape or meaning. The build version
 * is checked too, so a release that changes how records are counted starts
 * every session over from its first byte once.
 */
const CHECKPOINT_FORMAT = 1;

/** Bytes hashed at the start of the transcript and again just before the saved offset. */
const FINGERPRINT_BYTES = 8 * 1024;

/**
 * A checkpoint is rewritten whenever its transcript grows, so one untouched
 * this long belongs to a session that is no longer in use.
 */
const STALE_CHECKPOINT_MS = 7 * 24 * 60 * 60 * 1000;

const CHECKPOINT_PREFIX = 'scan-';

export function getTranscriptScanCacheDir(): string {
    return path.join(os.homedir(), '.cache', 'ccstatusline', 'transcript-scan');
}

export interface TranscriptScanCheckpoint {
    /** Offset just past the LF of the last record the state includes. */
    offset: number;
    state: unknown;
}

interface CheckpointFile {
    format: number;
    build: string;
    transcriptPath: string;
    dev: string;
    ino: string;
    offset: number;
    fingerprint: string;
    state: unknown;
}

function getCheckpointPath(cacheDir: string, resolvedTranscriptPath: string): string {
    const hash = createHash('sha256')
        .update(resolvedTranscriptPath)
        .digest('hex')
        .slice(0, 16);

    return path.join(cacheDir, `${CHECKPOINT_PREFIX}${hash}.json`);
}

function readBytes(fd: number, position: number, length: number): Buffer {
    const buffer = Buffer.alloc(length);
    let filled = 0;
    while (filled < length) {
        const bytesRead = fs.readSync(fd, buffer, filled, length - filled, position + filled);
        if (bytesRead === 0) {
            break;
        }
        filled += bytesRead;
    }

    return buffer.subarray(0, filled);
}

/**
 * Hash of the bytes a checkpoint at `offset` was built from that change when
 * the file is rewritten rather than appended to: its first bytes and the bytes
 * just before `offset`. Claude Code only appends to a transcript, so these
 * still match after any number of new records.
 */
function fingerprint(fd: number, offset: number): string {
    const tailStart = Math.max(0, offset - FINGERPRINT_BYTES);

    return createHash('sha256')
        .update(String(offset))
        .update(readBytes(fd, 0, Math.min(offset, FINGERPRINT_BYTES)))
        .update(readBytes(fd, tailStart, offset - tailStart))
        .digest('hex');
}

/**
 * The checkpoint saved for this transcript, or null when there is none or it
 * no longer describes the start of the file: another file now has the path,
 * the file shrank or was rewritten, or another build or format saved it.
 */
export function readTranscriptScanCheckpoint(
    cacheDir: string,
    transcriptPath: string,
    fd: number,
    stat: fs.BigIntStats
): TranscriptScanCheckpoint | null {
    try {
        const resolvedPath = path.resolve(transcriptPath);
        const saved = JSON.parse(fs.readFileSync(getCheckpointPath(cacheDir, resolvedPath), 'utf-8')) as Partial<CheckpointFile> | null;
        if (typeof saved !== 'object' || saved === null) {
            return null;
        }

        const { offset } = saved;
        if (saved.format !== CHECKPOINT_FORMAT
            || saved.build !== getPackageVersion()
            || saved.transcriptPath !== resolvedPath
            || saved.dev !== stat.dev.toString()
            || saved.ino !== stat.ino.toString()
            || typeof offset !== 'number'
            || !Number.isSafeInteger(offset)
            || offset < 0
            || offset > Number(stat.size)
            || saved.fingerprint !== fingerprint(fd, offset)) {
            return null;
        }

        return { offset, state: saved.state };
    } catch {
        return null;
    }
}

function pruneStaleCheckpoints(cacheDir: string, nowMs: number): void {
    let names: string[];
    try {
        names = fs.readdirSync(cacheDir);
    } catch {
        return;
    }

    for (const name of names) {
        if (!name.startsWith(CHECKPOINT_PREFIX)) {
            continue;
        }

        const filePath = path.join(cacheDir, name);
        try {
            if (nowMs - fs.statSync(filePath).mtimeMs > STALE_CHECKPOINT_MS) {
                fs.unlinkSync(filePath);
            }
        } catch {
            // Another render may have replaced or removed it.
        }
    }
}

/**
 * Save a checkpoint for this transcript. Best effort: a render must not fail
 * because the cache can't be written, it just scans from the start next time.
 */
export function writeTranscriptScanCheckpoint(
    cacheDir: string,
    transcriptPath: string,
    fd: number,
    stat: fs.BigIntStats,
    checkpoint: TranscriptScanCheckpoint
): void {
    const resolvedPath = path.resolve(transcriptPath);
    const checkpointPath = getCheckpointPath(cacheDir, resolvedPath);
    // Renders for one session can overlap, so each writes its own temp file
    // and renames it over the checkpoint: a reader never sees half of one.
    const tempPath = `${checkpointPath}.${process.pid}.tmp`;

    try {
        const isNew = !fs.existsSync(checkpointPath);
        const file: CheckpointFile = {
            format: CHECKPOINT_FORMAT,
            build: getPackageVersion(),
            transcriptPath: resolvedPath,
            dev: stat.dev.toString(),
            ino: stat.ino.toString(),
            offset: checkpoint.offset,
            fingerprint: fingerprint(fd, checkpoint.offset),
            state: checkpoint.state
        };

        fs.mkdirSync(cacheDir, { recursive: true });
        fs.writeFileSync(tempPath, JSON.stringify(file), 'utf-8');
        fs.renameSync(tempPath, checkpointPath);

        // New checkpoints are rare (a new session, or a rewritten transcript),
        // so they are the moment to drop those of sessions no longer in use.
        if (isNew) {
            pruneStaleCheckpoints(cacheDir, Date.now());
        }
    } catch {
        try {
            fs.unlinkSync(tempPath);
        } catch {
            // Nothing was written, or the temp file is held open; pruning removes it later.
        }
    }
}
