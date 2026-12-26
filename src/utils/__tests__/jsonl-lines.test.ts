import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    afterEach,
    describe,
    expect,
    it,
    vi
} from 'vitest';

import {
    JSONL_READ_CHUNK_BYTES,
    iterateJsonlLines,
    iterateJsonlLinesInRange,
    iterateJsonlLinesReverseSync,
    iterateJsonlLinesSync,
    parseJsonlLine
} from '../jsonl-lines';

async function collectAsync(filePath: string): Promise<string[]> {
    const lines: string[] = [];
    for await (const line of iterateJsonlLines(filePath)) {
        lines.push(line);
    }

    return lines;
}

function collectSync(filePath: string): string[] {
    return Array.from(iterateJsonlLinesSync(filePath));
}

/** Stops after `limit` lines so a reader that repeats lines fails the assertion instead of hanging. */
function collectReverse(filePath: string, limit = 10): string[] {
    const lines: string[] = [];
    for (const line of iterateJsonlLinesReverseSync(filePath)) {
        lines.push(line);
        if (lines.length >= limit) {
            break;
        }
    }

    return lines;
}

describe('jsonl line streaming', () => {
    const tempRoots: string[] = [];

    afterEach(() => {
        vi.restoreAllMocks();
        while (tempRoots.length > 0) {
            const root = tempRoots.pop();
            if (root) {
                fs.rmSync(root, { recursive: true, force: true });
            }
        }
    });

    function writeTranscript(name: string, content: string): string {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccstatusline-jsonl-lines-'));
        tempRoots.push(root);
        const filePath = path.join(root, name);
        fs.writeFileSync(filePath, content);
        return filePath;
    }

    it('reads lf and crlf lines without requiring a trailing newline', async () => {
        const filePath = writeTranscript('mixed.jsonl', [
            '{"id":1}',
            '{"id":2}\r',
            '{"id":3}'
        ].join('\n'));

        await expect(collectAsync(filePath)).resolves.toEqual([
            '{"id":1}',
            '{"id":2}',
            '{"id":3}'
        ]);
        expect(collectSync(filePath)).toEqual([
            '{"id":1}',
            '{"id":2}',
            '{"id":3}'
        ]);
    });

    it('skips empty lines like the previous whole-file trim/split path', async () => {
        const filePath = writeTranscript('empty-lines.jsonl', '\n{"a":1}\n\n{"b":2}\n\n');

        await expect(collectAsync(filePath)).resolves.toEqual([
            '{"a":1}',
            '{"b":2}'
        ]);
        expect(collectSync(filePath)).toEqual([
            '{"a":1}',
            '{"b":2}'
        ]);
    });

    it('handles multi-byte utf-8 sequences that span sync read chunks', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccstatusline-jsonl-lines-'));
        tempRoots.push(root);
        const filePath = path.join(root, 'utf8.jsonl');

        const opening = '{"value":"';
        const emoji = '😀';
        const line = `${opening}${'x'.repeat(JSONL_READ_CHUNK_BYTES - Buffer.byteLength(opening) - 2)}${emoji}"}`;
        fs.writeFileSync(filePath, line, 'utf8');

        const lines = collectSync(filePath);
        expect(lines).toEqual([line]);
    });

    it('reads a record spanning many sync chunks followed by another record', () => {
        const filePath = writeTranscript('long-record.jsonl', [
            `{"value":"${'x'.repeat(6 * JSONL_READ_CHUNK_BYTES)}"}`,
            '{"value":"next"}'
        ].join('\n'));

        const lines = Array.from(iterateJsonlLinesSync(filePath));

        expect(lines).toHaveLength(2);
        expect(nth(lines, 0)).toHaveLength((6 * JSONL_READ_CHUNK_BYTES) + 12);
        expect(nth(lines, 1)).toBe('{"value":"next"}');
    });

    it('uses LF-only record boundaries consistently in async and sync readers', async () => {
        const unicodeRecord = JSON.stringify({ value: 'before\u2028middle\u2029after' });
        const filePath = writeTranscript('unicode-separators.jsonl', `${unicodeRecord}\n{"value":"next"}\n`);

        const asyncLines = await collectAsync(filePath);
        const syncLines = collectSync(filePath);

        expect(asyncLines).toEqual([unicodeRecord, '{"value":"next"}']);
        expect(syncLines).toEqual(asyncLines);
        expect(asyncLines.map(parseJsonlLine)).not.toContain(null);
    });

    it('preserves lone carriage returns as content rather than record boundaries', async () => {
        const filePath = writeTranscript('lone-cr.jsonl', 'left\rright\nnext');

        await expect(collectAsync(filePath)).resolves.toEqual([
            'left\rright',
            'next'
        ]);
        expect(collectSync(filePath)).toEqual(['left\rright', 'next']);
    });

    it('strips a UTF-8 BOM from the first record in both readers', async () => {
        const filePath = writeTranscript('bom.jsonl', '\uFEFF{"value":1}\n{"value":2}\n');

        const asyncLines = await collectAsync(filePath);
        const syncLines = collectSync(filePath);

        expect(asyncLines).toEqual(['{"value":1}', '{"value":2}']);
        expect(syncLines).toEqual(asyncLines);
        expect(asyncLines.map(parseJsonlLine)).not.toContain(null);
    });

    it('reads records from newest to oldest without loading earlier content', () => {
        const filePath = writeTranscript('reverse.jsonl', '\uFEFF{"value":1}\r\n{"value":2}\n{"value":3}');

        expect(Array.from(iterateJsonlLinesReverseSync(filePath))).toEqual([
            '{"value":3}',
            '{"value":2}',
            '{"value":1}'
        ]);
    });

    it('reverse-reads a UTF-8 record spanning multiple chunks', () => {
        const opening = '{"value":"';
        const longLine = `${opening}${'x'.repeat((2 * JSONL_READ_CHUNK_BYTES) - Buffer.byteLength(opening) - 2)}😀"}`;
        const filePath = writeTranscript('reverse-long.jsonl', `${longLine}\n{"value":"latest"}`);

        const lines = Array.from(iterateJsonlLinesReverseSync(filePath));

        expect(lines).toEqual([
            '{"value":"latest"}',
            longLine
        ]);
    });

    it('reverse-reads a file that starts with an empty line', () => {
        const filePath = writeTranscript('reverse-leading-newline.jsonl', '\n{"value":1}\n{"value":2}\n');

        expect(collectReverse(filePath)).toEqual([
            '{"value":2}',
            '{"value":1}'
        ]);
    });

    it('reverse-reads a chunk whose first byte is a newline', () => {
        // The last chunk starts at size - JSONL_READ_CHUNK_BYTES, which is the newline after `older`.
        const older = '{"value":"older"}';
        const latest = `{"value":"${'x'.repeat(JSONL_READ_CHUNK_BYTES - 14)}"}`;
        const filePath = writeTranscript('reverse-chunk-newline.jsonl', `${older}\n${latest}\n`);

        expect(fs.statSync(filePath).size - JSONL_READ_CHUNK_BYTES).toBe(older.length);
        const lines = collectReverse(filePath).map(line => (line === latest ? 'latest' : line));
        expect(lines).toEqual(['latest', older]);
    });

    it('never reads the file as one string, which would throw past the max string length', async () => {
        const filePath = writeTranscript('stream.jsonl', [
            '{"line":1}',
            '{"line":2}',
            '{"line":3}'
        ].join('\n'));

        const readFile = vi.spyOn(fs, 'readFile');
        const readFileSync = vi.spyOn(fs, 'readFileSync');

        const asyncLines = await collectAsync(filePath);
        const syncLines = collectSync(filePath);

        expect(asyncLines).toEqual([
            '{"line":1}',
            '{"line":2}',
            '{"line":3}'
        ]);
        expect(syncLines).toEqual(asyncLines);
        expect(readFile).not.toHaveBeenCalled();
        expect(readFileSync).not.toHaveBeenCalled();
    });

    it('streams files containing many records across multiple chunks', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccstatusline-jsonl-lines-'));
        tempRoots.push(root);
        const filePath = path.join(root, 'chunked.jsonl');

        const lineCount = 5000;
        const handle = fs.openSync(filePath, 'w');
        try {
            for (let i = 0; i < lineCount; i++) {
                fs.writeSync(handle, `{"i":${i},"pad":"${'z'.repeat(200)}"}\n`);
            }
        } finally {
            fs.closeSync(handle);
        }

        const lines = await collectAsync(filePath);
        expect(lines).toHaveLength(lineCount);
        expect(nth(lines, 0)).toBe(`{"i":0,"pad":"${'z'.repeat(200)}"}`);
        expect(nth(lines, lineCount - 1)).toBe(`{"i":${lineCount - 1},"pad":"${'z'.repeat(200)}"}`);

        const syncLines = collectSync(filePath);
        expect(syncLines).toHaveLength(lineCount);
    }, 30000);

    it('rejects stream open errors through the async reader', async () => {
        const missingPath = path.join(os.tmpdir(), 'ccstatusline-jsonl-lines-missing', 'missing.jsonl');

        await expect(collectAsync(missingPath)).rejects.toThrow();
    });
});

/** Indexed access that fails loudly, since the config forbids non-null assertions. */
function nth<T>(items: readonly T[], index: number): T {
    const item = items[index];
    if (item === undefined) {
        throw new Error(`no element at index ${index}`);
    }

    return item;
}

describe('jsonl line streaming over a byte range', () => {
    const tempRoots: string[] = [];

    afterEach(() => {
        while (tempRoots.length > 0) {
            const root = tempRoots.pop();
            if (root) {
                fs.rmSync(root, { recursive: true, force: true });
            }
        }
    });

    function writeTemp(content: string | Buffer): string {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccstatusline-jsonl-range-'));
        tempRoots.push(root);
        const filePath = path.join(root, 'session.jsonl');
        fs.writeFileSync(filePath, content);
        return filePath;
    }

    async function collectRange(filePath: string, start: number, end?: number): Promise<{ line: string; endOffset: number | null }[]> {
        const fd = fs.openSync(filePath, 'r');
        try {
            const lines: { line: string; endOffset: number | null }[] = [];
            for await (const entry of iterateJsonlLinesInRange(fd, start, end ?? fs.fstatSync(fd).size)) {
                lines.push(entry);
            }
            return lines;
        } finally {
            fs.closeSync(fd);
        }
    }

    it('reports where each line ends, counting CR and multi-byte bytes', async () => {
        const filePath = writeTemp('{"a":"✓"}\r\n\n{"b":2}\n');

        expect(await collectRange(filePath, 0)).toEqual([
            { line: '{"a":"✓"}', endOffset: Buffer.byteLength('{"a":"✓"}\r\n') },
            { line: '{"b":2}', endOffset: Buffer.byteLength('{"a":"✓"}\r\n\n{"b":2}\n') }
        ]);
    });

    it('resumes at a reported offset with exactly the lines after it', async () => {
        const filePath = writeTemp('{"a":1}\n{"b":2}\n{"c":3}\n');
        const [first] = await collectRange(filePath, 0);

        expect((await collectRange(filePath, first?.endOffset ?? 0)).map(entry => entry.line)).toEqual(['{"b":2}', '{"c":3}']);
    });

    it('marks a final line without an LF as unfinished', async () => {
        const filePath = writeTemp('{"a":1}\n{"b":');

        expect(await collectRange(filePath, 0)).toEqual([
            { line: '{"a":1}', endOffset: 8 },
            { line: '{"b":', endOffset: null }
        ]);
    });

    it('stops at the end offset even when the file is longer', async () => {
        const filePath = writeTemp('{"a":1}\n{"b":2}\n');

        expect(await collectRange(filePath, 0, 8)).toEqual([{ line: '{"a":1}', endOffset: 8 }]);
        expect(await collectRange(filePath, 8, 8)).toEqual([]);
    });

    it('strips a BOM only from the first line of the file', async () => {
        const filePath = writeTemp('\ufeff{"a":1}\n\ufeff{"b":2}\n');
        const lines = await collectRange(filePath, 0);

        expect(lines.map(entry => entry.line)).toEqual(['{"a":1}', '\ufeff{"b":2}']);
        expect((await collectRange(filePath, lines[0]?.endOffset ?? 0)).map(entry => entry.line)).toEqual(['\ufeff{"b":2}']);
    });

    it('reports offsets for records that span several read chunks', async () => {
        const large = JSON.stringify({ text: 'é'.repeat(JSONL_READ_CHUNK_BYTES) });
        const filePath = writeTemp(`${large}\n{"b":2}\n`);
        const largeEnd = Buffer.byteLength(`${large}\n`);

        expect((await collectRange(filePath, 0)).map(entry => entry.endOffset)).toEqual([largeEnd, largeEnd + 8]);
        expect((await collectRange(filePath, largeEnd)).map(entry => entry.line)).toEqual(['{"b":2}']);
    });

    it('leaves the file descriptor open for the caller', async () => {
        const filePath = writeTemp('{"a":1}\n');
        const fd = fs.openSync(filePath, 'r');
        try {
            for await (const entry of iterateJsonlLinesInRange(fd, 0, 8)) {
                expect(entry.endOffset).toBe(8);
            }
            expect(fs.fstatSync(fd).size).toBe(8);
        } finally {
            fs.closeSync(fd);
        }
    });
});
