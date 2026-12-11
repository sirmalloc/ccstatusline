import type * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    expect,
    it
} from 'vitest';

const require = createRequire(import.meta.url);
const { execFileSync } = require('node:child_process') as typeof childProcess;

it('uses the configured tracking remote when the fetch refspec maps it under another remote name', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ccstatusline-git-upstream-'));
    try {
        const env = {
            ...process.env,
            HOME: directory,
            USERPROFILE: directory,
            GIT_CONFIG_GLOBAL: os.devNull,
            GIT_CONFIG_NOSYSTEM: '1'
        };
        const options = { cwd: directory, env, encoding: 'utf8' as const };
        const git = (args: string[]) => execFileSync('git', args, options).trim();

        git(['init', '--quiet', '--initial-branch=work']);
        git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '--allow-empty', '-m', 'Initial']);
        git(['remote', 'add', 'team', 'https://github.com/actual/project.git']);
        git(['remote', 'add', 'mirror', 'https://github.com/other/project.git']);
        git(['config', 'remote.team.fetch', '+refs/heads/*:refs/remotes/mirror/*']);
        git(['update-ref', 'refs/remotes/mirror/feature', 'HEAD']);
        git(['config', 'branch.work.remote', 'team']);
        git(['config', 'branch.work.merge', 'refs/heads/feature']);
        expect(git(['rev-parse', '--symbolic-full-name', '@{upstream}'])).toBe('refs/remotes/mirror/feature');
        expect(git(['for-each-ref', '--format=%(upstream:remotename)', 'refs/heads/work'])).toBe('team');

        const source = JSON.stringify(new URL('../git-remote.ts', import.meta.url).href);
        const script = `
            import { getUpstreamRemoteInfo } from ${source};
            console.log(getUpstreamRemoteInfo({ data: { cwd: process.cwd() } })?.owner);
        `;
        expect(execFileSync('bun', ['-e', script], options).trim()).toBe('actual');
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});
