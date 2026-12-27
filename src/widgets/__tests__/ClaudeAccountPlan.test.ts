import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi
} from 'vitest';

import type {
    RenderContext,
    WidgetItem
} from '../../types';
import { DEFAULT_SETTINGS } from '../../types/Settings';
import { ClaudeAccountPlanWidget } from '../ClaudeAccountPlan';

const ORIGINAL_HOME = process.env.HOME;
const ORIGINAL_CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR;

let tempHomeDir: string;

function render(options: {
    rawValue?: boolean;
    isPreview?: boolean;
    accountEmail?: RenderContext['accountEmail'];
} = {}): string | null {
    const {
        rawValue = false,
        isPreview = false,
        accountEmail
    } = options;

    const widget = new ClaudeAccountPlanWidget();
    const context: RenderContext = { isPreview, accountEmail };
    const item: WidgetItem = {
        id: 'claude-account-plan',
        type: 'claude-account-plan',
        rawValue
    };

    return widget.render(item, context, DEFAULT_SETTINGS);
}

function writeClaudeJson(organizationType: unknown, dir: string = tempHomeDir): void {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
        path.join(dir, '.claude.json'),
        JSON.stringify({ oauthAccount: { organizationType } }),
        'utf-8'
    );
}

describe('ClaudeAccountPlanWidget', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        delete process.env.CLAUDE_CONFIG_DIR;
        tempHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccstatusline-claude-account-plan-'));
    });

    afterEach(() => {
        fs.rmSync(tempHomeDir, { recursive: true, force: true });

        if (ORIGINAL_HOME === undefined) {
            delete process.env.HOME;
        } else {
            process.env.HOME = ORIGINAL_HOME;
        }

        if (ORIGINAL_CLAUDE_CONFIG_DIR === undefined) {
            delete process.env.CLAUDE_CONFIG_DIR;
        } else {
            process.env.CLAUDE_CONFIG_DIR = ORIGINAL_CLAUDE_CONFIG_DIR;
        }

        vi.restoreAllMocks();
    });

    it('returns labelled preview text in preview mode', () => {
        expect(render({ isPreview: true })).toBe('Plan: Max');
    });

    it('returns raw preview text in preview mode when rawValue is enabled', () => {
        expect(render({ isPreview: true, rawValue: true })).toBe('Max');
    });

    it.each([
        { organizationType: 'claude_max', label: 'Max' },
        { organizationType: 'claude_pro', label: 'Pro' },
        { organizationType: 'claude_enterprise', label: 'Enterprise' },
        { organizationType: 'claude_team', label: 'Team' }
    ])('maps $organizationType to $label', ({ organizationType, label }) => {
        delete process.env.HOME;
        vi.spyOn(os, 'homedir').mockReturnValue(tempHomeDir);
        writeClaudeJson(organizationType);

        expect(render()).toBe(`Plan: ${label}`);
    });

    it('passes an unknown organization type through verbatim', () => {
        delete process.env.HOME;
        vi.spyOn(os, 'homedir').mockReturnValue(tempHomeDir);
        writeClaudeJson('claude_future');

        expect(render()).toBe('Plan: claude_future');
    });

    it('returns the raw plan label when rawValue is enabled', () => {
        delete process.env.HOME;
        vi.spyOn(os, 'homedir').mockReturnValue(tempHomeDir);
        writeClaudeJson('claude_team');

        expect(render({ rawValue: true })).toBe('Team');
    });

    it('reads from $CLAUDE_CONFIG_DIR/.claude.json when CLAUDE_CONFIG_DIR is set', () => {
        const customConfigDir = path.join(tempHomeDir, '.claude-work');
        process.env.CLAUDE_CONFIG_DIR = customConfigDir;
        writeClaudeJson('claude_team', customConfigDir);

        expect(render()).toBe('Plan: Team');
    });

    it('does not fall back to $HOME/.claude.json when CLAUDE_CONFIG_DIR points to a dir without one', () => {
        const customConfigDir = path.join(tempHomeDir, '.claude-empty');
        fs.mkdirSync(customConfigDir, { recursive: true });
        process.env.CLAUDE_CONFIG_DIR = customConfigDir;

        vi.spyOn(os, 'homedir').mockReturnValue(tempHomeDir);
        writeClaudeJson('claude_max');

        expect(render()).toBeNull();
    });

    it('prefers the plan of the live login over the .claude.json snapshot', () => {
        delete process.env.CLAUDE_CONFIG_DIR;
        vi.spyOn(os, 'homedir').mockReturnValue(tempHomeDir);
        writeClaudeJson('claude_max');

        expect(render({ accountEmail: { status: 'available', email: 'current@example.com', organizationType: 'claude_team' } })).toBe('Plan: Team');
    });

    it('hides when the live lookup returned no organization type', () => {
        delete process.env.CLAUDE_CONFIG_DIR;
        vi.spyOn(os, 'homedir').mockReturnValue(tempHomeDir);
        writeClaudeJson('claude_max');

        expect(render({ accountEmail: { status: 'available', email: 'current@example.com', organizationType: null } })).toBeNull();
    });

    it('hides an unverified previous account when the current login lookup fails', () => {
        process.env.CLAUDE_CONFIG_DIR = tempHomeDir;
        writeClaudeJson('claude_max');

        expect(render({ accountEmail: { status: 'unavailable' } })).toBeNull();
        expect(render({ accountEmail: { status: 'unavailable' }, rawValue: true })).toBeNull();
    });

    it('falls back to .claude.json when there are no OAuth credentials', () => {
        delete process.env.CLAUDE_CONFIG_DIR;
        vi.spyOn(os, 'homedir').mockReturnValue(tempHomeDir);
        writeClaudeJson('claude_pro');

        expect(render({ accountEmail: { status: 'no-credentials' } })).toBe('Plan: Pro');
    });

    it('returns null when organizationType is not a string', () => {
        delete process.env.CLAUDE_CONFIG_DIR;
        vi.spyOn(os, 'homedir').mockReturnValue(tempHomeDir);
        writeClaudeJson(12345);

        expect(render()).toBeNull();
    });

    it('returns null when organizationType is empty', () => {
        delete process.env.CLAUDE_CONFIG_DIR;
        vi.spyOn(os, 'homedir').mockReturnValue(tempHomeDir);
        writeClaudeJson('');

        expect(render()).toBeNull();
    });

    it('returns null when .claude.json is missing', () => {
        process.env.CLAUDE_CONFIG_DIR = path.join(tempHomeDir, '.claude');

        expect(render()).toBeNull();
    });
});
