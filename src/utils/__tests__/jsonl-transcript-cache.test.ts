import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it
} from 'vitest';

import { getTranscriptAnalysis } from '../jsonl-metrics';
import { MIN_CACHEABLE_TRANSCRIPT_BYTES } from '../jsonl-transcript-cache';

function makeAssistantLine(id: string, input: number, output: number, padLen = 400): string {
    return JSON.stringify({
        type: 'assistant',
        timestamp: '2026-01-01T00:00:00.000Z',
        message: {
            id,
            role: 'assistant',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'a'.repeat(padLen) }],
            usage: {
                input_tokens: input,
                output_tokens: output,
                cache_read_input_tokens: 100,
                cache_creation_input_tokens: 50
            }
        }
    });
}

function makeUserLine(padLen = 400): string {
    return JSON.stringify({
        type: 'user',
        timestamp: '2026-01-01T00:00:01.000Z',
        message: { role: 'user', content: 'u'.repeat(padLen) }
    });
}

describe('jsonl-transcript-cache incremental analysis', () => {
    let tmpDir: string;
    let origXdgCache: string | undefined;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccstatusline-tcache-'));
        origXdgCache = process.env.XDG_CACHE_HOME;
        process.env.XDG_CACHE_HOME = path.join(tmpDir, 'cache');
    });

    afterEach(() => {
        if (origXdgCache === undefined) {
            delete process.env.XDG_CACHE_HOME;
        } else {
            process.env.XDG_CACHE_HOME = origXdgCache;
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('matches full scan on cold hit, warm hit, incremental append, and file replacement', async () => {
        const transcriptPath = path.join(tmpDir, 'session.jsonl');
        const initialLines: string[] = [];
        // Ensure file exceeds MIN_CACHEABLE_TRANSCRIPT_BYTES so disk caching activates
        const count = Math.ceil(MIN_CACHEABLE_TRANSCRIPT_BYTES / 400) + 10;
        for (let i = 0; i < count; i++) {
            initialLines.push(makeUserLine(400));
            initialLines.push(makeAssistantLine(`msg_${i}`, 10, 5, 400));
        }
        fs.writeFileSync(transcriptPath, `${initialLines.join('\n')}\n`, 'utf-8');

        // 1. Cold scan (populates cache)
        const cold = await getTranscriptAnalysis(transcriptPath, { includeTokenMetrics: true });
        expect(cold.tokenMetrics.inputTokens).toBe(count * 10);
        expect(cold.tokenMetrics.outputTokens).toBe(count * 5);

        // Verify cache file was created
        const cacheDir = path.join(tmpDir, 'cache', 'ccstatusline', 'transcript-cache');
        expect(fs.existsSync(cacheDir)).toBe(true);
        expect(fs.readdirSync(cacheDir).length).toBe(1);

        // 2. Warm cache hit (unchanged file)
        const warm = await getTranscriptAnalysis(transcriptPath, { includeTokenMetrics: true });
        expect(warm.tokenMetrics).toEqual(cold.tokenMetrics);

        // 3. Incremental append (only appended bytes scanned)
        const appended = `${makeAssistantLine('msg_appended_1', 25, 15, 200)}\n${makeAssistantLine('msg_appended_2', 30, 20, 200)}\n`;
        fs.appendFileSync(transcriptPath, appended, 'utf-8');

        const afterAppend = await getTranscriptAnalysis(transcriptPath, { includeTokenMetrics: true });
        expect(afterAppend.tokenMetrics.inputTokens).toBe(count * 10 + 55);
        expect(afterAppend.tokenMetrics.outputTokens).toBe(count * 5 + 35);

        // 4. File replacement / truncation (must invalidate cache and rescan cleanly)
        fs.writeFileSync(transcriptPath, `${makeAssistantLine('msg_fresh', 7, 3, 100)}\n`, 'utf-8');
        const afterReplace = await getTranscriptAnalysis(transcriptPath, { includeTokenMetrics: true });
        expect(afterReplace.tokenMetrics.inputTokens).toBe(7);
        expect(afterReplace.tokenMetrics.outputTokens).toBe(3);
    });
});
