import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it
} from 'vitest';

import {
    CLAUDE_MEM_USER_AGENT,
    buildWorkerHeaders,
    clearClaudeMemMemoryCache,
    fetchClaudeMemProjectObservationCount,
    fetchClaudeMemStatus,
    getCachedClaudeMemStatus,
    hasClaudeMemWidgets,
    prefetchClaudeMemIfNeeded,
    probeClaudeMemHealth,
    resolveClaudeMemProject,
    validateWorkerBaseUrl
} from '../claude-mem-cache';

interface RecordedRequest {
    method: string;
    url: string;
    headers: http.IncomingHttpHeaders;
}

type RouteHandler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

async function startLoopbackServer(handler: RouteHandler): Promise<{
    baseUrl: string;
    requests: RecordedRequest[];
    close: () => Promise<void>;
}> {
    const requests: RecordedRequest[] = [];
    const server = http.createServer((req, res) => {
        requests.push({
            method: req.method ?? '',
            url: req.url ?? '',
            headers: { ...req.headers }
        });
        handler(req, res);
    });

    await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            resolve();
        });
    });

    const address = server.address();
    if (!address || typeof address === 'string') {
        throw new Error('Expected IPv4 loopback server address');
    }

    return {
        baseUrl: `http://127.0.0.1:${address.port}`,
        requests,
        close: () => new Promise<void>((resolve, reject) => {
            server.close((err) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve();
            });
        })
    };
}

describe('claude-mem-cache', () => {
    let tempCacheDir: string;
    const serversToClose: (() => Promise<void>)[] = [];

    beforeEach(() => {
        clearClaudeMemMemoryCache();
        tempCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccstatusline-claude-mem-'));
    });

    afterEach(async () => {
        clearClaudeMemMemoryCache();
        while (serversToClose.length > 0) {
            const close = serversToClose.pop();
            if (close) {
                await close();
            }
        }
        fs.rmSync(tempCacheDir, { recursive: true, force: true });
    });

    describe('validateWorkerBaseUrl', () => {
        it('accepts loopback URLs and strips trailing slashes', () => {
            expect(validateWorkerBaseUrl('http://127.0.0.1:37777/')).toBe('http://127.0.0.1:37777');
            expect(validateWorkerBaseUrl('http://localhost:37777')).toBe('http://localhost:37777');
            expect(validateWorkerBaseUrl('http://[::1]:37777/')).toBe('http://[::1]:37777');
        });

        it('rejects non-loopback hosts, non-HTTP protocols, credentials, and query strings', () => {
            expect(validateWorkerBaseUrl('https://example.com:37777')).toBeNull();
            expect(validateWorkerBaseUrl('http://192.168.1.50:37777')).toBeNull();
            expect(validateWorkerBaseUrl('file:///etc/passwd')).toBeNull();
            expect(validateWorkerBaseUrl('http://user:pass@127.0.0.1:37777')).toBeNull();
            expect(validateWorkerBaseUrl('http://127.0.0.1:37777?foo=bar')).toBeNull();
            expect(validateWorkerBaseUrl('not-a-url')).toBeNull();
            expect(validateWorkerBaseUrl('')).toBeNull();
        });
    });

    describe('buildWorkerHeaders', () => {
        it('always sets User-Agent and omits browser headers', () => {
            const headers = buildWorkerHeaders();
            expect(headers['User-Agent']).toBe(CLAUDE_MEM_USER_AGENT);
            expect(headers.Accept).toBe('application/json');
            expect(headers.Origin).toBeUndefined();
            expect(headers.Referer).toBeUndefined();
            expect(headers['Sec-Fetch-Site']).toBeUndefined();
            expect(headers['X-Claude-Mem-Token']).toBeUndefined();
            expect(headers.Authorization).toBeUndefined();
        });

        it('includes X-Claude-Mem-Token and Bearer authorization when configured', () => {
            const headers = buildWorkerHeaders('local-secret-token');
            expect(headers['User-Agent']).toBe(CLAUDE_MEM_USER_AGENT);
            expect(headers['X-Claude-Mem-Token']).toBe('local-secret-token');
            expect(headers.Authorization).toBe('Bearer local-secret-token');
        });
    });

    describe('resolveClaudeMemProject', () => {
        it('prefers explicit project, then workspace dirs, then cwd basename', () => {
            expect(resolveClaudeMemProject(
                { workspace: { project_dir: '/tmp/work/alpha' }, cwd: '/tmp/work/beta' },
                'custom-proj'
            )).toBe('custom-proj');
            expect(resolveClaudeMemProject({
                workspace: { project_dir: '/tmp/work/alpha/' },
                cwd: '/tmp/work/beta'
            })).toBe('alpha');
            expect(resolveClaudeMemProject({ workspace: { current_dir: '/tmp/work/gamma' } })).toBe('gamma');
            expect(resolveClaudeMemProject({ cwd: '/tmp/work/delta' })).toBe('delta');
            expect(resolveClaudeMemProject({}, '   ')).toBeNull();
            expect(resolveClaudeMemProject({})).toBeNull();
        });
    });

    describe('loopback HTTP worker probes', () => {
        it('sends required User-Agent, optional auth headers, and zero browser headers', async () => {
            const server = await startLoopbackServer((req, res) => {
                if (req.url === '/api/health') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ status: 'ok' }));
                    return;
                }
                if (req.url?.startsWith('/api/search?')) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        observations: [{ id: 1, project: 'demo-repo' }],
                        sessions: [],
                        prompts: [],
                        totalResults: 7,
                        query: ''
                    }));
                    return;
                }
                res.writeHead(404);
                res.end();
            });
            serversToClose.push(server.close);

            const result = await fetchClaudeMemStatus({
                baseUrl: server.baseUrl,
                project: 'demo-repo',
                token: 'tok-123',
                cacheDir: tempCacheDir
            });

            expect(result.status).toBe('online');
            expect(result.project).toBe('demo-repo');
            expect(result.observationCount).toBe(7);
            expect(server.requests).toHaveLength(2);
            expect(server.requests[0]?.url).toBe('/api/health');
            expect(server.requests[1]?.url).toBe('/api/search?format=json&project=demo-repo&limit=1');

            for (const recorded of server.requests) {
                expect(recorded.headers['user-agent']).toBe('claude-mem-ccstatusline/0.1.0');
                expect(recorded.headers['x-claude-mem-token']).toBe('tok-123');
                expect(recorded.headers.authorization).toBe('Bearer tok-123');
                expect(recorded.headers.origin).toBeUndefined();
                expect(recorded.headers.referer).toBeUndefined();
                const secFetchKeys = Object.keys(recorded.headers).filter(k => k.toLowerCase().startsWith('sec-fetch-'));
                expect(secFetchKeys).toEqual([]);
            }
        });

        it('fails closed on empty project before making any search request', async () => {
            const server = await startLoopbackServer((req, res) => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ status: 'ok', totalResults: 99 }));
            });
            serversToClose.push(server.close);

            expect(await fetchClaudeMemProjectObservationCount('', { baseUrl: server.baseUrl })).toBeNull();
            expect(await fetchClaudeMemProjectObservationCount('   ', { baseUrl: server.baseUrl })).toBeNull();
            expect(await fetchClaudeMemProjectObservationCount(undefined, { baseUrl: server.baseUrl })).toBeNull();
            expect(server.requests).toHaveLength(0);

            const statusWithoutProject = await fetchClaudeMemStatus({
                baseUrl: server.baseUrl,
                project: '   ',
                cacheDir: tempCacheDir
            });
            expect(statusWithoutProject.status).toBe('online');
            expect(statusWithoutProject.observationCount).toBeUndefined();
            expect(server.requests.map(r => r.url)).toEqual(['/api/health']);
        });

        it('defensively filters observations by project when worker returns mismatched project items', async () => {
            const server = await startLoopbackServer((req, res) => {
                if (req.url === '/api/health') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ status: 'ok' }));
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    observations: [
                        { id: 10, project: 'alpha-app' },
                        { id: 11, project: 'secret-other-repo' }
                    ],
                    totalResults: 2
                }));
            });
            serversToClose.push(server.close);

            const count = await fetchClaudeMemProjectObservationCount('alpha-app', { baseUrl: server.baseUrl });
            expect(count).toBe(1);
        });

        it('rejects redirects and oversized responses safely', async () => {
            const redirectServer = await startLoopbackServer((_req, res) => {
                res.writeHead(302, { Location: 'http://evil.example/steal' });
                res.end();
            });
            serversToClose.push(redirectServer.close);

            expect(await probeClaudeMemHealth({ baseUrl: redirectServer.baseUrl })).toBe(false);

            const oversizedServer = await startLoopbackServer((_req, res) => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ status: 'ok', padding: 'x'.repeat(2048) }));
            });
            serversToClose.push(oversizedServer.close);

            expect(await probeClaudeMemHealth({
                baseUrl: oversizedServer.baseUrl,
                maxResponseBytes: 256
            })).toBe(false);
        });

        it('degrades gracefully when worker is unreachable and honors cache & failure backoff', async () => {
            const server = await startLoopbackServer((_req, res) => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ status: 'ok', observations: [], totalResults: 4 }));
            });
            const closedUrl = server.baseUrl;
            await server.close();

            let nowMs = 1_000_000;
            const offline = await fetchClaudeMemStatus({
                baseUrl: closedUrl,
                project: 'demo-repo',
                cacheDir: tempCacheDir,
                now: () => nowMs
            });
            expect(offline).toEqual({
                status: 'offline',
                project: 'demo-repo',
                fetchedAt: nowMs
            });

            // Re-open a healthy server on a new URL to verify disk cache hit & backoff behavior
            const healthyServer = await startLoopbackServer((req, res) => {
                if (req.url === '/api/health') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ status: 'ok' }));
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ observations: [], totalResults: 5 }));
            });
            serversToClose.push(healthyServer.close);

            const firstOnline = await fetchClaudeMemStatus({
                baseUrl: healthyServer.baseUrl,
                project: 'demo-repo',
                cacheDir: tempCacheDir,
                now: () => nowMs
            });
            expect(firstOnline).toEqual({
                status: 'online',
                project: 'demo-repo',
                observationCount: 5,
                fetchedAt: nowMs
            });
            expect(healthyServer.requests).toHaveLength(2);

            // Within TTL, memory/disk cache serves without additional HTTP requests
            nowMs += 5_000;
            const cachedSync = getCachedClaudeMemStatus({
                baseUrl: healthyServer.baseUrl,
                project: 'demo-repo',
                cacheDir: tempCacheDir,
                now: () => nowMs
            });
            expect(cachedSync?.observationCount).toBe(5);

            const secondOnline = await fetchClaudeMemStatus({
                baseUrl: healthyServer.baseUrl,
                project: 'demo-repo',
                cacheDir: tempCacheDir,
                now: () => nowMs
            });
            expect(secondOnline.observationCount).toBe(5);
            expect(healthyServer.requests).toHaveLength(2);
        });

        it('does not probe when claude-mem widget is not configured (opt-in)', async () => {
            const server = await startLoopbackServer((_req, res) => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ status: 'ok' }));
            });
            serversToClose.push(server.close);

            expect(hasClaudeMemWidgets([[{ id: '1', type: 'model' }]])).toBe(false);
            const result = await prefetchClaudeMemIfNeeded(
                [[{ id: '1', type: 'model' }]],
                { cwd: '/tmp/my-repo' },
                { baseUrl: server.baseUrl, cacheDir: tempCacheDir }
            );
            expect(result).toBeNull();
            expect(server.requests).toHaveLength(0);
        });

        it('prefetches project-scoped status when claude-mem widget is configured', async () => {
            const server = await startLoopbackServer((req, res) => {
                if (req.url === '/api/health') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ status: 'ok' }));
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ observations: [{ id: 1, project: 'my-repo' }], totalResults: 3 }));
            });
            serversToClose.push(server.close);

            const result = await prefetchClaudeMemIfNeeded(
                [[{ id: '1', type: 'claude-mem' }]],
                { workspace: { project_dir: '/Users/dev/my-repo' } },
                { baseUrl: server.baseUrl, cacheDir: tempCacheDir }
            );

            expect(result?.status).toBe('online');
            expect(result?.project).toBe('my-repo');
            expect(result?.observationCount).toBe(3);
        });
    });
});
