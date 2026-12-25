import {
    describe,
    expect,
    it,
    vi
} from 'vitest';

import type { RenderContext } from '../../types/RenderContext';
import { DEFAULT_SETTINGS } from '../../types/Settings';
import type { WidgetItem } from '../../types/Widget';
import {
    calculateMaxWidthsFromPreRendered,
    preRenderAllWidgets,
    renderStatusLine
} from '../../utils/renderer';
import {
    ClaudeMemWidget,
    type ClaudeMemWidgetDeps
} from '../ClaudeMem';

function createDeps(overrides: Partial<ClaudeMemWidgetDeps> = {}): ClaudeMemWidgetDeps {
    return {
        getCachedClaudeMemStatus: () => null,
        resolveClaudeMemProject: (data, explicit) => explicit ?? (data?.cwd ? 'repo' : null),
        ...overrides
    };
}

function render(
    options: {
        isPreview?: boolean;
        rawValue?: boolean;
        hide?: string;
        label?: string;
        project?: string;
        cwd?: string;
        claudeMemData?: RenderContext['claudeMemData'];
    } = {},
    depOverrides: Partial<ClaudeMemWidgetDeps> = {}
): string | null {
    const widget = new ClaudeMemWidget(createDeps(depOverrides));
    const metadata: Record<string, string> = {};
    if (options.hide !== undefined) {
        metadata.hide = options.hide;
    }
    if (options.label !== undefined) {
        metadata.label = options.label;
    }
    if (options.project !== undefined) {
        metadata.project = options.project;
    }

    const item: WidgetItem = {
        id: 'claude-mem',
        type: 'claude-mem',
        rawValue: options.rawValue,
        metadata: Object.keys(metadata).length > 0 ? metadata : undefined
    };

    const context: RenderContext = {
        isPreview: options.isPreview,
        data: options.cwd ? { cwd: options.cwd } : undefined,
        claudeMemData: options.claudeMemData
    };

    return widget.render(item, context, DEFAULT_SETTINGS);
}

describe('ClaudeMemWidget', () => {
    it('is strictly opt-in and excluded from DEFAULT_SETTINGS lines', () => {
        const defaultTypes = DEFAULT_SETTINGS.lines.flat().map(item => item.type);
        expect(defaultTypes).not.toContain('claude-mem');
    });

    it('exposes expected metadata and capabilities', () => {
        const widget = new ClaudeMemWidget();
        expect(widget.getDisplayName()).toBe('Claude-Mem');
        expect(widget.getCategory()).toBe('Core');
        expect(widget.getDefaultColor()).toBe('cyan');
        expect(widget.getLabelPrefix()).toBe('CMEM: ');
        expect(widget.supportsRawValue()).toBe(true);
        expect(widget.supportsColors({ id: '1', type: 'claude-mem' })).toBe(true);
        expect(widget.getHideableStates()).toEqual([
            { key: 'offline', label: 'when Claude-Mem worker is offline' }
        ]);
    });

    it('renders preview in labeled and raw modes', () => {
        expect(render({ isPreview: true })).toBe('CMEM: ok (12)');
        expect(render({ isPreview: true, rawValue: true })).toBe('ok (12)');
    });

    it('renders online worker status with and without observation counts', () => {
        expect(render({ claudeMemData: { status: 'online', project: 'demo', observationCount: 42 } })).toBe('CMEM: ok (42)');

        expect(render({
            rawValue: true,
            claudeMemData: { status: 'online', project: 'demo', observationCount: 42 }
        })).toBe('ok (42)');

        expect(render({ claudeMemData: { status: 'online' } })).toBe('CMEM: ok');
    });

    it('degrades gracefully when offline or missing data and respects hide: offline', () => {
        expect(render({ claudeMemData: null })).toBe('CMEM: offline');
        expect(render({ claudeMemData: { status: 'offline' } })).toBe('CMEM: offline');
        expect(render({ rawValue: true, claudeMemData: { status: 'offline' } })).toBe('offline');
        expect(render({ hide: 'offline', claudeMemData: { status: 'offline' } })).toBeNull();
        expect(render({ hide: 'offline', claudeMemData: null })).toBeNull();
    });

    it('respects label overrides', () => {
        expect(render({
            label: 'Mem: ',
            claudeMemData: { status: 'online', project: 'demo', observationCount: 3 }
        })).toBe('Mem: ok (3)');
    });

    it('falls back to non-blocking disk cache helper when context.claudeMemData is omitted', () => {
        const getCachedClaudeMemStatus = vi.fn(() => ({
            status: 'online' as const,
            project: 'repo',
            observationCount: 9
        }));

        expect(render({ cwd: '/tmp/repo' }, { getCachedClaudeMemStatus })).toBe('CMEM: ok (9)');
        expect(getCachedClaudeMemStatus).toHaveBeenCalledWith({ project: 'repo' });
    });

    it('renders cleanly through the full statusline renderer pipeline', () => {
        const item: WidgetItem = { id: 'claude-mem', type: 'claude-mem' };
        const settings = { ...DEFAULT_SETTINGS, colorLevel: 0 as const, defaultPadding: '' };
        const context: RenderContext = {
            terminalWidth: 120,
            claudeMemData: { status: 'online', project: 'demo', observationCount: 5 }
        };
        const preRenderedLines = preRenderAllWidgets([[item]], settings, context);
        const preRendered = preRenderedLines[0] ?? [];
        const line = renderStatusLine(
            [item],
            settings,
            context,
            preRendered,
            calculateMaxWidthsFromPreRendered(preRenderedLines, settings)
        );
        expect(line).toBe('CMEM: ok (5)');
    });
});
