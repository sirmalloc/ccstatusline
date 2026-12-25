import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as os from 'node:os';
import * as path from 'node:path';

import type { StatusJSON } from '../types/StatusJSON';
import type { WidgetItem } from '../types/Widget';

export const CLAUDE_MEM_WIDGET_TYPE = 'claude-mem';
export const CLAUDE_MEM_DEFAULT_WORKER_URL = 'http://127.0.0.1:37777';
export const CLAUDE_MEM_USER_AGENT = 'claude-mem-ccstatusline/0.1.0';
export const CLAUDE_MEM_CACHE_TTL_MS = 15_000;
export const CLAUDE_MEM_FAILURE_BACKOFF_MS = 15_000;
export const CLAUDE_MEM_REQUEST_TIMEOUT_MS = 1_000;
export const CLAUDE_MEM_MAX_RESPONSE_BYTES = 256 * 1024;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

export type ClaudeMemWorkerStatus = 'online' | 'offline';

export interface ClaudeMemStatusData {
    status: ClaudeMemWorkerStatus;
    project?: string;
    observationCount?: number;
    fetchedAt?: number;
}

export interface ClaudeMemProbeOptions {
    baseUrl?: string;
    project?: string;
    token?: string;
    timeoutMs?: number;
    maxResponseBytes?: number;
    allowRemote?: boolean;
    cacheDir?: string;
    cacheTtlMs?: number;
    failureBackoffMs?: number;
    now?: () => number;
    bypassCache?: boolean;
}

interface StoredClaudeMemCache {
    version: 1;
    status: ClaudeMemWorkerStatus;
    project?: string;
    observationCount?: number;
    fetchedAt: number;
}

interface JsonHttpResponse {
    ok: boolean;
    statusCode?: number;
    body?: unknown;
}

const memoryCache = new Map<string, StoredClaudeMemCache>();

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getDefaultCacheDir(): string {
    return path.join(os.homedir(), '.cache', 'ccstatusline', 'claude-mem');
}

function isWithinAge(stampMs: number, nowMs: number, maxAgeMs: number): boolean {
    return Math.abs(nowMs - stampMs) < maxAgeMs;
}

export function validateWorkerBaseUrl(rawUrl?: string, allowRemote = false): string | null {
    const candidate = (rawUrl ?? process.env.CLAUDE_MEM_WORKER_URL ?? CLAUDE_MEM_DEFAULT_WORKER_URL).trim();
    if (candidate.length === 0) {
        return null;
    }

    let parsed: URL;
    try {
        parsed = new URL(candidate);
    } catch {
        return null;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
    }

    if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
        return null;
    }

    const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!allowRemote && !LOOPBACK_HOSTS.has(hostname)) {
        return null;
    }

    const normalizedPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${normalizedPath}`;
}

export function resolveClaudeMemProject(data?: StatusJSON, explicitProject?: string): string | null {
    if (explicitProject !== undefined) {
        const trimmed = explicitProject.trim();
        return trimmed.length > 0 ? trimmed : null;
    }

    const dirCandidates = [
        data?.workspace?.project_dir,
        data?.workspace?.current_dir,
        data?.cwd
    ];

    for (const candidate of dirCandidates) {
        if (typeof candidate !== 'string') {
            continue;
        }
        const trimmed = candidate.trim().replace(/[\\/]+$/, '');
        if (trimmed.length === 0) {
            continue;
        }
        const base = path.basename(trimmed);
        if (base.length > 0 && base !== '.' && base !== '..') {
            return base;
        }
    }

    return null;
}

export function hasClaudeMemWidgets(lines: WidgetItem[][]): boolean {
    return lines.some(line => line.some(item => item.type === CLAUDE_MEM_WIDGET_TYPE));
}

export function buildWorkerHeaders(token?: string): Record<string, string> {
    const headers: Record<string, string> = {
        'User-Agent': CLAUDE_MEM_USER_AGENT,
        'Accept': 'application/json'
    };

    const resolvedToken = (token ?? process.env.CLAUDE_MEM_API_TOKEN ?? process.env.CLAUDE_MEM_TOKEN ?? '').trim();
    if (resolvedToken.length > 0) {
        headers['X-Claude-Mem-Token'] = resolvedToken;
        headers.Authorization = `Bearer ${resolvedToken}`;
    }

    return headers;
}

function getCacheKey(baseUrl: string, project: string | null): string {
    return createHash('sha256')
        .update(baseUrl)
        .update('\0')
        .update(project ?? '')
        .digest('hex')
        .slice(0, 16);
}

function getCachePaths(cacheDir: string, key: string) {
    return {
        cacheFile: path.join(cacheDir, `status-${key}.json`),
        lockFile: path.join(cacheDir, `status-${key}.lock`),
        inFlightDir: path.join(cacheDir, `status-${key}.inflight`)
    };
}

function ensureCacheDirExists(cacheDir: string): void {
    if (!fs.existsSync(cacheDir)) {
        fs.mkdirSync(cacheDir, { recursive: true });
    }
}

function readDiskCache(cacheFile: string): StoredClaudeMemCache | null {
    try {
        if (!fs.existsSync(cacheFile)) {
            return null;
        }
        const raw = fs.readFileSync(cacheFile, 'utf8');
        const parsed: unknown = JSON.parse(raw);
        if (!isRecord(parsed) || parsed.version !== 1) {
            return null;
        }
        if (parsed.status !== 'online' && parsed.status !== 'offline') {
            return null;
        }
        if (typeof parsed.fetchedAt !== 'number' || !Number.isFinite(parsed.fetchedAt)) {
            return null;
        }
        if (parsed.project !== undefined && typeof parsed.project !== 'string') {
            return null;
        }
        if (parsed.observationCount !== undefined
            && (typeof parsed.observationCount !== 'number' || !Number.isFinite(parsed.observationCount))) {
            return null;
        }
        return {
            version: 1,
            status: parsed.status,
            project: parsed.project,
            observationCount: parsed.observationCount,
            fetchedAt: parsed.fetchedAt
        };
    } catch {
        return null;
    }
}

function writeDiskCache(cacheDir: string, cacheFile: string, entry: StoredClaudeMemCache): void {
    const tmpFile = `${cacheFile}.tmp`;
    try {
        ensureCacheDirExists(cacheDir);
        fs.writeFileSync(tmpFile, JSON.stringify(entry), 'utf8');
        fs.renameSync(tmpFile, cacheFile);
    } catch {
        try {
            if (fs.existsSync(tmpFile)) {
                fs.unlinkSync(tmpFile);
            }
        } catch {
            // Best-effort cleanup
        }
    }
}

function isFailureLockActive(lockFile: string, nowMs: number, backoffMs: number): boolean {
    try {
        const mtimeMs = fs.statSync(lockFile).mtimeMs;
        return isWithinAge(mtimeMs, nowMs, backoffMs);
    } catch {
        return false;
    }
}

function writeFailureLock(cacheDir: string, lockFile: string): void {
    try {
        ensureCacheDirExists(cacheDir);
        fs.writeFileSync(lockFile, '', 'utf8');
    } catch {
        // Best-effort lock
    }
}

function clearFailureLock(lockFile: string): void {
    try {
        if (fs.existsSync(lockFile)) {
            fs.unlinkSync(lockFile);
        }
    } catch {
        // Best-effort cleanup
    }
}

function clearOwnFetchLock(inFlightDir: string, owner: string): void {
    try {
        fs.unlinkSync(path.join(inFlightDir, owner));
        fs.rmdirSync(inFlightDir);
    } catch {
        // Best-effort cleanup
    }
}

type LockClaimResult
    = | { kind: 'acquired'; owner: string }
        | { kind: 'contended' }
        | { kind: 'unavailable' };

function acquireFetchLock(cacheDir: string, inFlightDir: string, nowMs: number, backoffMs: number): LockClaimResult {
    let stagingDir: string | undefined;
    try {
        ensureCacheDirExists(cacheDir);
        stagingDir = fs.mkdtempSync(`${inFlightDir}-`);
        const owner = path.basename(stagingDir);
        fs.writeFileSync(path.join(stagingDir, owner), '', 'utf8');

        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                fs.renameSync(stagingDir, inFlightDir);
                return { kind: 'acquired', owner };
            } catch (error) {
                const code = (error as NodeJS.ErrnoException).code;
                if (code !== 'EEXIST' && code !== 'ENOTEMPTY') {
                    return { kind: 'unavailable' };
                }
            }

            const [existingOwner] = fs.readdirSync(inFlightDir);
            if (!existingOwner) {
                return { kind: 'contended' };
            }
            const existingMtimeMs = fs.statSync(path.join(inFlightDir, existingOwner)).mtimeMs;
            if (isWithinAge(existingMtimeMs, nowMs, backoffMs)) {
                return { kind: 'contended' };
            }
            clearOwnFetchLock(inFlightDir, existingOwner);
        }
    } catch {
        return { kind: 'unavailable' };
    } finally {
        if (stagingDir) {
            try {
                fs.rmSync(stagingDir, { recursive: true, force: true });
            } catch {
                // Best-effort cleanup
            }
        }
    }

    return { kind: 'contended' };
}

function requestJson(
    urlString: string,
    headers: Record<string, string>,
    timeoutMs: number,
    maxResponseBytes: number
): Promise<JsonHttpResponse> {
    let target: URL;
    try {
        target = new URL(urlString);
    } catch {
        return Promise.resolve({ ok: false });
    }

    const requester = target.protocol === 'https:' ? https.request : http.request;

    return new Promise((resolve) => {
        let settled = false;
        const timers: { deadline?: ReturnType<typeof setTimeout> } = {};

        const finish = (result: JsonHttpResponse) => {
            if (settled) {
                return;
            }
            settled = true;
            if (timers.deadline !== undefined) {
                clearTimeout(timers.deadline);
            }
            resolve(result);
        };

        const request = requester(
            target,
            {
                method: 'GET',
                headers,
                timeout: timeoutMs,
                agent: false
            },
            (response) => {
                const statusCode = response.statusCode;
                if (statusCode === undefined || statusCode < 200 || statusCode >= 300) {
                    response.resume();
                    finish({ ok: false, statusCode });
                    return;
                }

                const chunks: Buffer[] = [];
                let totalBytes = 0;

                response.on('data', (chunk: Buffer | string) => {
                    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
                    totalBytes += buf.length;
                    if (totalBytes > maxResponseBytes) {
                        request.destroy();
                        finish({ ok: false, statusCode });
                        return;
                    }
                    chunks.push(buf);
                });

                response.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8').trim();
                    if (text.length === 0) {
                        finish({ ok: true, statusCode, body: {} });
                        return;
                    }
                    try {
                        const parsed: unknown = JSON.parse(text);
                        finish({ ok: true, statusCode, body: parsed });
                    } catch {
                        finish({ ok: false, statusCode });
                    }
                });

                response.on('aborted', () => {
                    finish({ ok: false, statusCode });
                });
                response.on('error', () => {
                    finish({ ok: false, statusCode });
                });
            }
        );

        request.on('error', () => {
            finish({ ok: false });
        });
        request.on('timeout', () => {
            request.destroy();
            finish({ ok: false });
        });

        timers.deadline = setTimeout(() => {
            request.destroy();
            finish({ ok: false });
        }, timeoutMs);

        request.end();
    });
}

export async function probeClaudeMemHealth(options: ClaudeMemProbeOptions = {}): Promise<boolean> {
    const validatedUrl = validateWorkerBaseUrl(options.baseUrl, options.allowRemote ?? false);
    if (!validatedUrl) {
        return false;
    }

    const headers = buildWorkerHeaders(options.token);
    const timeoutMs = options.timeoutMs ?? CLAUDE_MEM_REQUEST_TIMEOUT_MS;
    const maxBytes = options.maxResponseBytes ?? CLAUDE_MEM_MAX_RESPONSE_BYTES;

    const response = await requestJson(`${validatedUrl}/api/health`, headers, timeoutMs, maxBytes);
    if (!response.ok) {
        return false;
    }

    if (isRecord(response.body)) {
        if (response.body.ok === false || response.body.status === 'error') {
            return false;
        }
    }

    return true;
}

export async function fetchClaudeMemProjectObservationCount(
    project: string | undefined | null,
    options: ClaudeMemProbeOptions = {}
): Promise<number | null> {
    if (typeof project !== 'string' || project.trim().length === 0) {
        return null;
    }

    const validatedUrl = validateWorkerBaseUrl(options.baseUrl, options.allowRemote ?? false);
    if (!validatedUrl) {
        return null;
    }

    const trimmedProject = project.trim();
    const headers = buildWorkerHeaders(options.token);
    const timeoutMs = options.timeoutMs ?? CLAUDE_MEM_REQUEST_TIMEOUT_MS;
    const maxBytes = options.maxResponseBytes ?? CLAUDE_MEM_MAX_RESPONSE_BYTES;
    const searchUrl = `${validatedUrl}/api/search?format=json&project=${encodeURIComponent(trimmedProject)}&limit=1`;

    const response = await requestJson(searchUrl, headers, timeoutMs, maxBytes);
    if (!response.ok || !isRecord(response.body)) {
        return null;
    }

    const observations = response.body.observations;
    if (Array.isArray(observations)) {
        const matchingObservations = observations.filter((entry) => {
            if (!isRecord(entry)) {
                return false;
            }
            if (typeof entry.project === 'string') {
                return entry.project === trimmedProject;
            }
            return true;
        });

        const hasMismatchedObservation = observations.some(
            entry => isRecord(entry) && typeof entry.project === 'string' && entry.project !== trimmedProject
        );

        if (hasMismatchedObservation) {
            return matchingObservations.length;
        }

        if (typeof response.body.totalResults === 'number'
            && Number.isFinite(response.body.totalResults)
            && response.body.totalResults >= 0) {
            return Math.floor(response.body.totalResults);
        }

        return matchingObservations.length;
    }

    if (typeof response.body.totalResults === 'number'
        && Number.isFinite(response.body.totalResults)
        && response.body.totalResults >= 0) {
        return Math.floor(response.body.totalResults);
    }

    return null;
}

function toStatusData(entry: StoredClaudeMemCache): ClaudeMemStatusData {
    return {
        status: entry.status,
        project: entry.project,
        observationCount: entry.observationCount,
        fetchedAt: entry.fetchedAt
    };
}

export function getCachedClaudeMemStatus(options: ClaudeMemProbeOptions = {}): ClaudeMemStatusData | null {
    const validatedUrl = validateWorkerBaseUrl(options.baseUrl, options.allowRemote ?? false);
    if (!validatedUrl) {
        return null;
    }

    const project = options.project !== undefined ? (options.project.trim() || null) : null;
    const key = getCacheKey(validatedUrl, project);
    const nowMs = (options.now ?? Date.now)();
    const ttlMs = options.cacheTtlMs ?? CLAUDE_MEM_CACHE_TTL_MS;
    const cacheDir = options.cacheDir ?? getDefaultCacheDir();
    const { cacheFile } = getCachePaths(cacheDir, key);

    const inMem = memoryCache.get(key);
    if (inMem && isWithinAge(inMem.fetchedAt, nowMs, ttlMs)) {
        return toStatusData(inMem);
    }

    const onDisk = readDiskCache(cacheFile);
    if (onDisk && isWithinAge(onDisk.fetchedAt, nowMs, ttlMs)) {
        memoryCache.set(key, onDisk);
        return toStatusData(onDisk);
    }

    return null;
}

export function clearClaudeMemMemoryCache(): void {
    memoryCache.clear();
}

export async function fetchClaudeMemStatus(options: ClaudeMemProbeOptions = {}): Promise<ClaudeMemStatusData> {
    const project = options.project !== undefined ? (options.project.trim() || undefined) : undefined;
    const validatedUrl = validateWorkerBaseUrl(options.baseUrl, options.allowRemote ?? false);
    if (!validatedUrl) {
        return { status: 'offline', project };
    }

    const nowMs = (options.now ?? Date.now)();
    const ttlMs = options.cacheTtlMs ?? CLAUDE_MEM_CACHE_TTL_MS;
    const backoffMs = options.failureBackoffMs ?? CLAUDE_MEM_FAILURE_BACKOFF_MS;
    const cacheDir = options.cacheDir ?? getDefaultCacheDir();
    const key = getCacheKey(validatedUrl, project ?? null);
    const { cacheFile, lockFile, inFlightDir } = getCachePaths(cacheDir, key);

    if (!options.bypassCache) {
        const cached = getCachedClaudeMemStatus({ ...options, baseUrl: validatedUrl, project });
        if (cached) {
            return cached;
        }

        if (isFailureLockActive(lockFile, nowMs, backoffMs)) {
            return { status: 'offline', project };
        }
    }

    const lockClaim: LockClaimResult = options.bypassCache
        ? { kind: 'unavailable' }
        : acquireFetchLock(cacheDir, inFlightDir, nowMs, backoffMs);
    if (!options.bypassCache && lockClaim.kind === 'contended') {
        const latest = readDiskCache(cacheFile);
        if (latest && isWithinAge(latest.fetchedAt, nowMs, ttlMs)) {
            memoryCache.set(key, latest);
            return toStatusData(latest);
        }
        return { status: 'offline', project };
    }
    const owner = lockClaim.kind === 'acquired' ? lockClaim.owner : null;

    try {
        if (!options.bypassCache) {
            const latest = readDiskCache(cacheFile);
            if (latest && isWithinAge(latest.fetchedAt, nowMs, ttlMs)) {
                memoryCache.set(key, latest);
                return toStatusData(latest);
            }
            if (isFailureLockActive(lockFile, nowMs, backoffMs)) {
                return { status: 'offline', project };
            }
        }

        const healthy = await probeClaudeMemHealth({ ...options, baseUrl: validatedUrl });
        if (!healthy) {
            if (!options.bypassCache) {
                writeFailureLock(cacheDir, lockFile);
            }
            const offlineEntry: StoredClaudeMemCache = {
                version: 1,
                status: 'offline',
                project,
                fetchedAt: nowMs
            };
            return toStatusData(offlineEntry);
        }

        const observationCount = project
            ? (await fetchClaudeMemProjectObservationCount(project, { ...options, baseUrl: validatedUrl })) ?? undefined
            : undefined;

        const onlineEntry: StoredClaudeMemCache = {
            version: 1,
            status: 'online',
            project,
            observationCount,
            fetchedAt: nowMs
        };

        if (!options.bypassCache) {
            memoryCache.set(key, onlineEntry);
            clearFailureLock(lockFile);
            writeDiskCache(cacheDir, cacheFile, onlineEntry);
        }

        return toStatusData(onlineEntry);
    } finally {
        if (owner !== null) {
            clearOwnFetchLock(inFlightDir, owner);
        }
    }
}

export async function prefetchClaudeMemIfNeeded(
    lines: WidgetItem[][],
    data?: StatusJSON,
    options: ClaudeMemProbeOptions = {}
): Promise<ClaudeMemStatusData | null> {
    if (!hasClaudeMemWidgets(lines)) {
        return null;
    }

    const explicitItemProject = lines
        .flat()
        .find(item => item.type === CLAUDE_MEM_WIDGET_TYPE && item.metadata?.project?.trim())
        ?.metadata?.project;

    const project = options.project
        ?? resolveClaudeMemProject(data, explicitItemProject)
        ?? undefined;

    try {
        return await fetchClaudeMemStatus({ ...options, project });
    } catch {
        return { status: 'offline', project };
    }
}
