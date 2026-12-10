import * as os from 'node:os';
import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi
} from 'vitest';

import type { RenderContext } from '../../types/RenderContext';
import { DEFAULT_SETTINGS } from '../../types/Settings';
import type { WidgetItem } from '../../types/Widget';
import { ProjectDirWidget } from '../ProjectDir';

describe('ProjectDirWidget', () => {
    const widget = new ProjectDirWidget();

    beforeEach(() => {
        vi.spyOn(os, 'homedir').mockReturnValue('/Users/alice');
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    const item = (metadata?: Record<string, string>, rawValue?: boolean): WidgetItem => ({
        id: 'project-dir',
        type: 'project-dir',
        metadata,
        rawValue
    });

    const moved: RenderContext = {
        data: {
            cwd: '/Users/alice/tickets/1234',
            workspace: {
                current_dir: '/Users/alice/tickets/1234',
                project_dir: '/Users/alice/Projects/my-app'
            }
        }
    };

    it('shows the project directory, not the current one, after the session changed directory', () => {
        expect(widget.render(item(), moved, DEFAULT_SETTINGS)).toBe('project: /Users/alice/Projects/my-app');
    });

    it('keeps the current working dir options', () => {
        expect(widget.render(item({ abbreviateHome: 'true' }), moved, DEFAULT_SETTINGS)).toBe('project: ~/Projects/my-app');
        expect(widget.render(item({ segments: '1' }), moved, DEFAULT_SETTINGS)).toBe('project: .../my-app');
        expect(widget.render(item(undefined, true), moved, DEFAULT_SETTINGS)).toBe('/Users/alice/Projects/my-app');
    });

    it('renders nothing without a project directory', () => {
        expect(widget.render(item(), { data: { cwd: '/Users/alice/Projects/my-app' } }, DEFAULT_SETTINGS)).toBeNull();
        expect(widget.render(item(), { data: { workspace: { project_dir: '  ' } } }, DEFAULT_SETTINGS)).toBeNull();
        expect(widget.render(item(), {}, DEFAULT_SETTINGS)).toBeNull();
    });

    it('renders a preview', () => {
        expect(widget.render(item(), { isPreview: true }, DEFAULT_SETTINGS)).toContain('project: ');
    });

    it('names itself apart from Current Working Dir', () => {
        expect(widget.getDisplayName()).toBe('Project Dir');
    });
});
