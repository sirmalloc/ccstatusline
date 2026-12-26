import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    afterEach,
    describe,
    expect,
    it
} from 'vitest';

import {
    getTranscriptAnalysis,
    type TranscriptAnalysis,
    type TranscriptAnalysisOptions
} from '../jsonl-metrics';

const EVERY_RECORD_PART: TranscriptAnalysisOptions = {
    includeSessionDuration: true,
    includeCompactionStats: true,
    includeThinkingEffort: true,
    includeSessionName: true
};

const DAY_MS = 24 * 60 * 60 * 1000;

function at(minute: number): string {
    return new Date(Date.UTC(2026, 0, 1, 10, minute)).toISOString();
}

function usageRecord(params: {
    minute: number;
    id?: string;
    input: number;
    output: number;
    read?: number;
    creation?: number;
    stopReason?: string | null;
    isSidechain?: boolean;
    isApiErrorMessage?: boolean;
}): string {
    return JSON.stringify({
        type: 'assistant',
        timestamp: at(params.minute),
        isSidechain: params.isSidechain,
        isApiErrorMessage: params.isApiErrorMessage,
        message: {
            id: params.id,
            stop_reason: params.stopReason,
            usage: {
                input_tokens: params.input,
                output_tokens: params.output,
                cache_read_input_tokens: params.read ?? 0,
                cache_creation_input_tokens: params.creation ?? 0
            }
        }
    });
}

function userRecord(minute: number, content: string): string {
    return JSON.stringify({ type: 'user', timestamp: at(minute), message: { role: 'user', content } });
}

// Every kind of record a part of the scan reacts to, in an order that crosses
// each state change: usage before and after stop_reason appears, a response
// split around another one, sidechain and API error usage, compactions with
// and without postTokens, title and effort changes, multi-byte text, CRLF, a
// blank line, a malformed line, and a response still in progress at the end.
const TRANSCRIPT = [
    userRecord(0, 'héllo — ✓ 日本語'),
    usageRecord({ minute: 1, id: 'msg_a', input: 10, output: 5 }),
    usageRecord({ minute: 1, id: 'msg_a', input: 10, output: 8 }),
    JSON.stringify({ type: 'custom-title', customTitle: 'Refactor ✓' }),
    JSON.stringify({ type: 'ai-title', aiTitle: 'Automatic title' }),
    userRecord(2, '<local-command-stdout>Set effort level to high</local-command-stdout>'),
    usageRecord({ minute: 3, id: 'msg_b', input: 20, output: 3, stopReason: null }),
    usageRecord({ minute: 3, id: 'msg_b', input: 20, output: 12, stopReason: 'end_turn' }),
    usageRecord({ minute: 4, id: 'msg_side', input: 7, output: 2, stopReason: 'end_turn', isSidechain: true }),
    usageRecord({ minute: 4, id: 'msg_err', input: 9, output: 1, stopReason: 'end_turn', isApiErrorMessage: true }),
    '{"type": "assistant", broken',
    '',
    JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        timestamp: at(5),
        compactMetadata: { trigger: 'auto', preTokens: 150000, postTokens: 12000 }
    }),
    `${userRecord(6, 'after the compaction')}\r`,
    usageRecord({ minute: 7, id: 'msg_c', input: 30, output: 9, read: 100, creation: 50, stopReason: 'tool_use' }),
    usageRecord({ minute: 7, id: 'msg_interrupted', input: 33, output: 2, stopReason: null }),
    userRecord(8, '<local-command-stdout>Set model to Opus with xhigh effort</local-command-stdout>'),
    usageRecord({ minute: 9, id: 'msg_a', input: 10, output: 11, stopReason: 'end_turn' }),
    usageRecord({ minute: 10, id: 'msg_d', input: 40, output: 4, stopReason: null }),
    usageRecord({ minute: 11, id: 'msg_d', input: 40, output: 20, stopReason: 'end_turn' }),
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', timestamp: at(12), compactMetadata: { trigger: 'manual' } }),
    usageRecord({ minute: 13, id: 'msg_e', input: 50, output: 6, stopReason: null })
];

describe('transcript scan checkpoints', () => {
    const tempRoots: string[] = [];

    afterEach(() => {
        while (tempRoots.length > 0) {
            const root = tempRoots.pop();
            if (root) {
                fs.rmSync(root, { recursive: true, force: true });
            }
        }
    });

    function setup(): { transcriptPath: string; cacheDir: string } {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccstatusline-scan-cache-'));
        tempRoots.push(root);
        return {
            transcriptPath: path.join(root, 'session.jsonl'),
            cacheDir: path.join(root, 'cache')
        };
    }

    function scanFromCheckpoint(
        transcriptPath: string,
        cacheDir: string,
        options: TranscriptAnalysisOptions = EVERY_RECORD_PART
    ): Promise<TranscriptAnalysis> {
        return getTranscriptAnalysis(transcriptPath, { ...options, scanCacheDir: cacheDir });
    }

    function scanWholeFile(
        transcriptPath: string,
        options: TranscriptAnalysisOptions = EVERY_RECORD_PART
    ): Promise<TranscriptAnalysis> {
        return getTranscriptAnalysis(transcriptPath, options);
    }

    function readCheckpoint(cacheDir: string): { offset: number; state: Record<string, unknown> } {
        const names = fs.readdirSync(cacheDir).filter(name => name.endsWith('.json'));
        expect(names).toHaveLength(1);
        return JSON.parse(fs.readFileSync(path.join(cacheDir, names[0] ?? ''), 'utf-8')) as { offset: number; state: Record<string, unknown> };
    }

    // Two large records around a small one, so the small one sits outside the
    // bytes a checkpoint fingerprints at the start of the file and before its offset.
    function writePaddedTranscript(transcriptPath: string, input: number): void {
        const padding = 'x'.repeat(20 * 1024);
        fs.writeFileSync(transcriptPath, [
            userRecord(0, padding),
            usageRecord({ minute: 1, id: 'msg_mid', input, output: 10, stopReason: 'end_turn' }),
            userRecord(2, padding)
        ].map(line => `${line}\n`).join(''));
    }

    it('matches a whole-file scan after every appended record', async () => {
        const { transcriptPath, cacheDir } = setup();
        fs.writeFileSync(transcriptPath, '');

        let checkpointOffset = 0;
        for (const line of TRANSCRIPT) {
            fs.appendFileSync(transcriptPath, `${line}\n`);

            expect(await scanFromCheckpoint(transcriptPath, cacheDir)).toEqual(await scanWholeFile(transcriptPath));
            // A blank line holds no record, so the checkpoint may stay before it.
            checkpointOffset = line === '' ? checkpointOffset : fs.statSync(transcriptPath).size;
            expect(readCheckpoint(cacheDir).offset).toBe(checkpointOffset);
        }
    });

    it('matches a whole-file scan when records arrive in pieces', async () => {
        const { transcriptPath, cacheDir } = setup();
        const bytes = Buffer.from(TRANSCRIPT.map(line => `${line}\n`).join(''));
        // Uneven sizes split records, and multi-byte characters, at many points.
        const pieceSizes = [1, 3, 7, 16, 41, 97];
        fs.writeFileSync(transcriptPath, '');

        let written = 0;
        for (let piece = 0; written < bytes.length; piece++) {
            const next = Math.min(bytes.length, written + (pieceSizes[piece % pieceSizes.length] ?? 1));
            fs.appendFileSync(transcriptPath, bytes.subarray(written, next));
            written = next;

            expect(await scanFromCheckpoint(transcriptPath, cacheDir)).toEqual(await scanWholeFile(transcriptPath));
        }
    });

    it('counts a final record with no newline yet without saving it', async () => {
        const { transcriptPath, cacheDir } = setup();
        const complete = usageRecord({ minute: 1, id: 'msg_a', input: 10, output: 5, stopReason: 'end_turn' });
        const unfinished = usageRecord({ minute: 2, id: 'msg_b', input: 20, output: 7, stopReason: 'end_turn' });
        fs.writeFileSync(transcriptPath, `${complete}\n${unfinished}`);

        const first = await scanFromCheckpoint(transcriptPath, cacheDir);
        expect(first.tokenMetrics).toMatchObject({ inputTokens: 30 });
        expect(readCheckpoint(cacheDir).offset).toBe(Buffer.byteLength(`${complete}\n`));

        fs.appendFileSync(transcriptPath, '\n');
        const second = await scanFromCheckpoint(transcriptPath, cacheDir);
        expect(second.tokenMetrics).toMatchObject({ inputTokens: 30 });
        expect(second).toEqual(await scanWholeFile(transcriptPath));
    });

    it('does not save the in-progress response it counts for display', async () => {
        const { transcriptPath, cacheDir } = setup();
        fs.writeFileSync(transcriptPath, [
            usageRecord({ minute: 1, id: 'msg_a', input: 10, output: 5, stopReason: 'end_turn' }),
            usageRecord({ minute: 2, id: 'msg_b', input: 20, output: 3, stopReason: null })
        ].map(line => `${line}\n`).join(''));

        const inProgress = await scanFromCheckpoint(transcriptPath, cacheDir);
        expect(inProgress.tokenMetrics).toMatchObject({ inputTokens: 30, outputTokens: 8 });

        // The interrupted response never finishes; the next one replaces it.
        fs.appendFileSync(transcriptPath, `${usageRecord({ minute: 3, id: 'msg_c', input: 40, output: 9, stopReason: 'end_turn' })}\n`);
        const next = await scanFromCheckpoint(transcriptPath, cacheDir);
        expect(next.tokenMetrics).toMatchObject({ inputTokens: 50, outputTokens: 14 });
        expect(next).toEqual(await scanWholeFile(transcriptPath));
    });

    it('reads only the bytes appended after the checkpoint', async () => {
        const { transcriptPath, cacheDir } = setup();
        writePaddedTranscript(transcriptPath, 100);
        expect((await scanFromCheckpoint(transcriptPath, cacheDir)).tokenMetrics).toMatchObject({ inputTokens: 100 });

        // Change a record the checkpoint already covers, in place and at the
        // same length, then append. Only a scan that skipped the covered bytes
        // still reports the old value.
        writePaddedTranscript(transcriptPath, 900);
        fs.appendFileSync(transcriptPath, `${usageRecord({ minute: 3, id: 'msg_new', input: 1, output: 1, stopReason: 'end_turn' })}\n`);

        expect((await scanFromCheckpoint(transcriptPath, cacheDir)).tokenMetrics).toMatchObject({ inputTokens: 101 });
        expect((await scanWholeFile(transcriptPath)).tokenMetrics).toMatchObject({ inputTokens: 901 });
    });

    it('starts over when another file replaces the transcript', async () => {
        const { transcriptPath, cacheDir } = setup();
        writePaddedTranscript(transcriptPath, 100);
        await scanFromCheckpoint(transcriptPath, cacheDir);

        // Same bytes where the checkpoint looks, so only the inode tells them apart.
        const replacement = `${transcriptPath}.new`;
        writePaddedTranscript(replacement, 900);
        fs.renameSync(replacement, transcriptPath);

        const result = await scanFromCheckpoint(transcriptPath, cacheDir);
        expect(result.tokenMetrics).toMatchObject({ inputTokens: 900 });
        expect(result).toEqual(await scanWholeFile(transcriptPath));
    });

    it('starts over when the transcript was rewritten from the start', async () => {
        const { transcriptPath, cacheDir } = setup();
        fs.writeFileSync(transcriptPath, TRANSCRIPT.slice(0, 10).map(line => `${line}\n`).join(''));
        await scanFromCheckpoint(transcriptPath, cacheDir);

        fs.writeFileSync(transcriptPath, TRANSCRIPT.slice(2).map(line => `${line}\n`).join(''));

        expect(await scanFromCheckpoint(transcriptPath, cacheDir)).toEqual(await scanWholeFile(transcriptPath));
    });

    it('starts over when the transcript shrank below the checkpoint', async () => {
        const { transcriptPath, cacheDir } = setup();
        fs.writeFileSync(transcriptPath, TRANSCRIPT.map(line => `${line}\n`).join(''));
        await scanFromCheckpoint(transcriptPath, cacheDir);

        fs.writeFileSync(transcriptPath, TRANSCRIPT.slice(0, 5).map(line => `${line}\n`).join(''));

        expect(await scanFromCheckpoint(transcriptPath, cacheDir)).toEqual(await scanWholeFile(transcriptPath));
    });

    it('ignores and replaces a checkpoint it cannot read', async () => {
        const { transcriptPath, cacheDir } = setup();
        fs.writeFileSync(transcriptPath, TRANSCRIPT.map(line => `${line}\n`).join(''));
        await scanFromCheckpoint(transcriptPath, cacheDir);
        const [name] = fs.readdirSync(cacheDir);
        fs.writeFileSync(path.join(cacheDir, name ?? ''), '{"format": 1, "offset": ');

        expect(await scanFromCheckpoint(transcriptPath, cacheDir)).toEqual(await scanWholeFile(transcriptPath));
        expect(readCheckpoint(cacheDir).offset).toBe(fs.statSync(transcriptPath).size);
    });

    it('starts over when a checkpoint holds a state of another shape', async () => {
        const { transcriptPath, cacheDir } = setup();
        fs.writeFileSync(transcriptPath, TRANSCRIPT.map(line => `${line}\n`).join(''));
        await scanFromCheckpoint(transcriptPath, cacheDir);
        const [name] = fs.readdirSync(cacheDir);
        const checkpointPath = path.join(cacheDir, name ?? '');
        const checkpoint = readCheckpoint(cacheDir);
        fs.writeFileSync(checkpointPath, JSON.stringify({ ...checkpoint, state: { ...checkpoint.state, token: { metrics: 'stale' } } }));

        expect(await scanFromCheckpoint(transcriptPath, cacheDir)).toEqual(await scanWholeFile(transcriptPath));
    });

    it('still reads the whole transcript when speed metrics are requested', async () => {
        const { transcriptPath, cacheDir } = setup();
        fs.writeFileSync(transcriptPath, TRANSCRIPT.map(line => `${line}\n`).join(''));
        const options: TranscriptAnalysisOptions = { ...EVERY_RECORD_PART, includeSpeedMetrics: true, speedWindowSeconds: [60] };

        expect(await scanFromCheckpoint(transcriptPath, cacheDir, options)).toEqual(await scanWholeFile(transcriptPath, options));
        expect(fs.existsSync(cacheDir)).toBe(false);
    });

    it('still renders when the checkpoint cannot be written', async () => {
        const { transcriptPath, cacheDir } = setup();
        fs.writeFileSync(transcriptPath, TRANSCRIPT.map(line => `${line}\n`).join(''));
        fs.writeFileSync(cacheDir, 'a file where the cache directory should be');

        expect(await scanFromCheckpoint(transcriptPath, cacheDir)).toEqual(await scanWholeFile(transcriptPath));
    });

    it('reports zeros for a missing transcript, as a whole-file scan does', async () => {
        const { transcriptPath, cacheDir } = setup();

        expect(await scanFromCheckpoint(transcriptPath, cacheDir)).toEqual(await scanWholeFile(transcriptPath));
        expect(fs.existsSync(cacheDir)).toBe(false);
    });

    it('drops checkpoints of sessions unused for a week when it saves a new one', async () => {
        const { transcriptPath, cacheDir } = setup();
        fs.mkdirSync(cacheDir, { recursive: true });
        const stale = path.join(cacheDir, 'scan-0000000000000000.json');
        const recent = path.join(cacheDir, 'scan-1111111111111111.json');
        const unrelated = path.join(cacheDir, 'notes.json');
        for (const filePath of [stale, recent, unrelated]) {
            fs.writeFileSync(filePath, '{}');
        }
        const eightDaysAgo = new Date(Date.now() - 8 * DAY_MS);
        fs.utimesSync(stale, eightDaysAgo, eightDaysAgo);
        fs.utimesSync(unrelated, eightDaysAgo, eightDaysAgo);
        fs.writeFileSync(transcriptPath, `${TRANSCRIPT[0]}\n`);

        await scanFromCheckpoint(transcriptPath, cacheDir);

        expect(fs.existsSync(stale)).toBe(false);
        expect(fs.existsSync(recent)).toBe(true);
        expect(fs.existsSync(unrelated)).toBe(true);
    });
});
