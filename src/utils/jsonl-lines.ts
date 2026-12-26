import * as fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

/** Read size for both sync iterators. Exported so tests size records against it rather than a copy. */
export const JSONL_READ_CHUNK_BYTES = 1024 * 1024;

/**
 * Splits byte chunks using JSONL's LF delimiter without interpreting Unicode
 * line separators or lone carriage returns as record boundaries.
 */
class JsonlLineSplitter {
    private decoder = new StringDecoder('utf8');
    private readonly fragments: string[] = [];
    private hasBytesInLine = false;
    private isFirstLine = true;

    private bytesWritten = 0;
    /** Bytes written up to and including the LF that ended the line finished last. */
    lineEndOffset = 0;

    /** @param stripBom - Whether the first line may begin with a BOM, as it can only at the start of a file. */
    constructor(stripBom = true) {
        this.isFirstLine = stripBom;
    }

    * write(chunk: Buffer): Generator<string> {
        const chunkOffset = this.bytesWritten;
        this.bytesWritten += chunk.length;
        let start = 0;
        let newline = chunk.indexOf(0x0a, start);

        while (newline !== -1) {
            this.append(chunk.subarray(start, newline));
            const line = this.finishLine();
            this.lineEndOffset = chunkOffset + newline + 1;
            if (line !== null) {
                yield line;
            }

            start = newline + 1;
            newline = chunk.indexOf(0x0a, start);
        }

        this.append(chunk.subarray(start));
    }

    * end(): Generator<string> {
        if (!this.hasBytesInLine) {
            return;
        }

        const line = this.finishLine();
        if (line !== null) {
            yield line;
        }
    }

    private append(bytes: Buffer): void {
        if (bytes.length === 0) {
            return;
        }

        this.hasBytesInLine = true;
        const decoded = this.decoder.write(bytes);
        if (decoded.length > 0) {
            this.fragments.push(decoded);
        }
    }

    private finishLine(): string | null {
        const decodedTail = this.decoder.end();
        if (decodedTail.length > 0) {
            this.fragments.push(decodedTail);
        }

        let line = this.fragments.join('');
        this.fragments.length = 0;
        this.decoder = new StringDecoder('utf8');
        this.hasBytesInLine = false;

        if (this.isFirstLine) {
            this.isFirstLine = false;
            if (line.charCodeAt(0) === 0xfeff) {
                line = line.slice(1);
            }
        }

        if (line.endsWith('\r')) {
            line = line.slice(0, -1);
        }

        return line.length > 0 ? line : null;
    }
}

/**
 * Index of the last LF before `end`, or -1 when there is none. Buffer.lastIndexOf
 * counts a negative offset from the end of the buffer, so `end === 0` must not
 * reach it: the search would wrap around to the chunk's last newline.
 */
function lastNewlineBefore(chunk: Buffer, end: number): number {
    return end > 0 ? chunk.lastIndexOf(0x0a, end - 1) : -1;
}

function decodeReverseLine(segments: Buffer[], totalBytes: number, stripBom: boolean): string | null {
    let lineBuffer: Buffer;
    if (segments.length === 1) {
        const segment = segments[0];
        if (!segment) {
            return null;
        }
        lineBuffer = segment;
    } else {
        lineBuffer = Buffer.concat(segments.slice().reverse(), totalBytes);
    }

    let line = lineBuffer.toString('utf8');
    if (stripBom && line.charCodeAt(0) === 0xfeff) {
        line = line.slice(1);
    }
    if (line.endsWith('\r')) {
        line = line.slice(0, -1);
    }

    return line.length > 0 ? line : null;
}

/**
 * Stream a JSONL file line-by-line without materializing the whole file as one
 * string. Claude Code session transcripts can exceed Node's max string length
 * (~512MB / 0x1fffffe8), so `fs.readFile(..., 'utf-8')` throws and callers that
 * catch the error end up reporting zeros.
 */
export async function* iterateJsonlLines(filePath: string): AsyncGenerator<string> {
    const stream = fs.createReadStream(filePath, { highWaterMark: JSONL_READ_CHUNK_BYTES });
    const splitter = new JsonlLineSplitter();
    // Active read errors reject the async iterator. This listener also covers a
    // late close error emitted after iterator cleanup on network filesystems.
    stream.on('error', () => undefined);

    try {
        for await (const chunk of stream as AsyncIterable<Buffer>) {
            for (const line of splitter.write(chunk)) {
                yield line;
            }
        }

        for (const line of splitter.end()) {
            yield line;
        }
    } finally {
        stream.destroy();
    }
}

function readIntoBuffer(fd: number, buffer: Buffer, length: number, position: number): Promise<number> {
    return new Promise((resolve, reject) => {
        fs.read(fd, buffer, 0, length, position, (error, bytesRead) => {
            if (error) {
                reject(error);
                return;
            }
            resolve(bytesRead);
        });
    });
}

export interface JsonlLineAt {
    line: string;
    /** Offset just past the LF that ends the line, or null for a final line that has no LF yet. */
    endOffset: number | null;
}

/**
 * Stream the records in bytes `start` to `end` of an open file. `start` must be
 * the start of a line: 0 or just past an LF. Each complete line comes with the
 * offset where it ends, so a caller can resume after it; a final line without
 * an LF may still be being written. The caller keeps ownership of `fd`.
 */
export async function* iterateJsonlLinesInRange(fd: number, start: number, end: number): AsyncGenerator<JsonlLineAt> {
    if (end <= start) {
        return;
    }

    // fs.read rather than a read stream: destroying a stream closes its fd
    // even with autoClose off, in Node and in Bun.
    const buffer = Buffer.allocUnsafe(Math.min(JSONL_READ_CHUNK_BYTES, end - start));
    const splitter = new JsonlLineSplitter(start === 0);
    let position = start;

    while (position < end) {
        const bytesRead = await readIntoBuffer(fd, buffer, Math.min(buffer.length, end - position), position);
        if (bytesRead === 0) {
            break;
        }
        position += bytesRead;

        for (const line of splitter.write(buffer.subarray(0, bytesRead))) {
            yield { line, endOffset: start + splitter.lineEndOffset };
        }
    }

    for (const line of splitter.end()) {
        yield { line, endOffset: null };
    }
}

/**
 * Synchronous line iterator for call sites that cannot be async.
 * Decodes chunk segments incrementally so multi-byte UTF-8 sequences and long
 * records spanning chunks remain correct without repeatedly copying prefixes.
 */
export function* iterateJsonlLinesSync(filePath: string): Generator<string> {
    const fd = fs.openSync(filePath, 'r');
    try {
        const scratch = Buffer.allocUnsafe(JSONL_READ_CHUNK_BYTES);
        const splitter = new JsonlLineSplitter();

        for (;;) {
            const bytesRead = fs.readSync(fd, scratch, 0, scratch.length, null);
            if (bytesRead === 0) {
                break;
            }

            for (const line of splitter.write(scratch.subarray(0, bytesRead))) {
                yield line;
            }
        }

        for (const line of splitter.end()) {
            yield line;
        }
    } finally {
        fs.closeSync(fd);
    }
}

/**
 * Reads JSONL records from newest to oldest without loading the whole file.
 * This is intended for widgets that only need the latest matching record.
 */
export function* iterateJsonlLinesReverseSync(filePath: string): Generator<string> {
    const fd = fs.openSync(filePath, 'r');
    try {
        let position = fs.fstatSync(fd).size;
        const segments: Buffer[] = [];
        let totalBytes = 0;

        while (position > 0) {
            const readSize = Math.min(JSONL_READ_CHUNK_BYTES, position);
            position -= readSize;

            const chunk = Buffer.allocUnsafe(readSize);
            fs.readSync(fd, chunk, 0, readSize, position);
            let end = chunk.length;
            let newline = lastNewlineBefore(chunk, end);

            while (newline !== -1) {
                const segment = chunk.subarray(newline + 1, end);
                if (segment.length > 0) {
                    segments.push(segment);
                    totalBytes += segment.length;
                }

                const line = decodeReverseLine(segments, totalBytes, false);
                segments.length = 0;
                totalBytes = 0;
                if (line !== null) {
                    yield line;
                }

                end = newline;
                newline = lastNewlineBefore(chunk, end);
            }

            if (end > 0) {
                const segment = chunk.subarray(0, end);
                segments.push(segment);
                totalBytes += segment.length;
            }
        }

        if (totalBytes > 0) {
            const line = decodeReverseLine(segments, totalBytes, true);
            if (line !== null) {
                yield line;
            }
        }
    } finally {
        fs.closeSync(fd);
    }
}

export function parseJsonlLine(line: string): unknown {
    try {
        return JSON.parse(line) as unknown;
    } catch {
        return null;
    }
}
