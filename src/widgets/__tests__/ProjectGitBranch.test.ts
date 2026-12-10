import { execFileSync } from 'node:child_process';
import {
    beforeEach,
    describe,
    expect,
    it,
    vi
} from 'vitest';

import type { RenderContext } from '../../types/RenderContext';
import { DEFAULT_SETTINGS } from '../../types/Settings';
import type { WidgetItem } from '../../types/Widget';
import { mockExecutableResolution } from '../../utils/__tests__/executable-path-test-helpers';
import { expectGitExecOptions } from '../../utils/__tests__/git-test-helpers';
import { clearGitCache } from '../../utils/git';
import { GIT_HARDENING_ARGS } from '../../utils/git-hardening';
import { ProjectGitBranchWidget } from '../ProjectGitBranch';

vi.mock('node:child_process', () => ({
    execSync: vi.fn(),
    execFileSync: vi.fn(),
    spawnSync: vi.fn()
}));

const mockExecFileSync = execFileSync as unknown as {
    mock: { calls: unknown[][] };
    mockReturnValueOnce: (value: string) => void;
};

const item: WidgetItem = { id: 'project-git-branch', type: 'project-git-branch' };

function render(context: RenderContext) {
    return new ProjectGitBranchWidget().render(item, context, DEFAULT_SETTINGS);
}

mockExecutableResolution();

describe('ProjectGitBranchWidget', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        clearGitCache();
    });

    it('reads the branch in the project directory, not the current one', () => {
        mockExecFileSync.mockReturnValueOnce('true\n');
        mockExecFileSync.mockReturnValueOnce('refs/heads/feature/login\n');

        expect(render({
            data: {
                cwd: '/tmp/elsewhere',
                workspace: { current_dir: '/tmp/elsewhere', project_dir: '/tmp/project' }
            }
        })).toBe('⎇ feature/login');
        expect(mockExecFileSync.mock.calls[0]?.[1]).toEqual([...GIT_HARDENING_ARGS, 'rev-parse', '--is-inside-work-tree']);
        expectGitExecOptions(mockExecFileSync.mock.calls[0]?.[2], '/tmp/project');
        expect(mockExecFileSync.mock.calls[1]?.[1]).toEqual([...GIT_HARDENING_ARGS, 'symbolic-ref', 'HEAD']);
        expectGitExecOptions(mockExecFileSync.mock.calls[1]?.[2], '/tmp/project');
    });

    it('renders nothing without a project directory', () => {
        expect(render({ data: { cwd: '/tmp/elsewhere' } })).toBeNull();
        expect(mockExecFileSync.mock.calls).toHaveLength(0);
    });

    it('renders the Git Branch preview', () => {
        expect(render({ isPreview: true })).toBe('⎇ main');
    });

    it('names itself apart from Git Branch', () => {
        expect(new ProjectGitBranchWidget().getDisplayName()).toBe('Project Git Branch');
    });
});
