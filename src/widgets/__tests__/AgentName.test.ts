import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it
} from 'vitest';

import type {
    RenderContext,
    WidgetItem
} from '../../types';
import { DEFAULT_SETTINGS } from '../../types/Settings';
import { AgentNameWidget } from '../AgentName';

let configDir: string;
let originalConfigDir: string | undefined;

function writeSession(pid: number, entry: Record<string, unknown>) {
    const sessionsDir = path.join(configDir, 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(path.join(sessionsDir, `${pid}.json`), JSON.stringify({ pid, ...entry }));
}

function render(sessionId: string | undefined, rawValue = false, isPreview = false) {
    const context: RenderContext = {
        data: sessionId ? { session_id: sessionId } : undefined,
        isPreview
    };
    const item: WidgetItem = {
        id: 'agent-name',
        type: 'agent-name',
        rawValue
    };

    return new AgentNameWidget().render(item, context, DEFAULT_SETTINGS);
}

describe('AgentNameWidget', () => {
    beforeEach(() => {
        configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccstatusline-agent-name-'));
        originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
        process.env.CLAUDE_CONFIG_DIR = configDir;
    });

    afterEach(() => {
        if (originalConfigDir === undefined) {
            delete process.env.CLAUDE_CONFIG_DIR;
        } else {
            process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
        }
        fs.rmSync(configDir, { recursive: true, force: true });
    });

    it('should have session category', () => {
        expect(new AgentNameWidget().getCategory()).toBe('Session');
    });

    it('should return preview text when in preview mode', () => {
        expect(render(undefined, false, true)).toBe('Agent: my-project-42');
    });

    it('should return raw preview text when in preview mode with rawValue', () => {
        expect(render(undefined, true, true)).toBe('my-project-42');
    });

    it('should render the name registered for the current session', () => {
        writeSession(101, { sessionId: 'other-session', name: 'other-project-12' });
        writeSession(202, { sessionId: 'this-session', name: 'my-project-42' });

        expect(render('this-session')).toBe('Agent: my-project-42');
        expect(render('this-session', true)).toBe('my-project-42');
    });

    it('should hide when no session matches', () => {
        writeSession(101, { sessionId: 'other-session', name: 'other-project-12' });

        expect(render('this-session')).toBeNull();
    });
});
