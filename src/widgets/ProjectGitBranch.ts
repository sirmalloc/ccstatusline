import type { RenderContext } from '../types/RenderContext';
import type { Settings } from '../types/Settings';
import type { WidgetItem } from '../types/Widget';

import { GitBranchWidget } from './GitBranch';
import {
    getProjectDir,
    withProjectDir
} from './shared/project-dir';

export class ProjectGitBranchWidget extends GitBranchWidget {
    override getDescription(): string { return 'Shows the git branch of the directory the session started in'; }
    override getDisplayName(): string { return 'Project Git Branch'; }

    override render(item: WidgetItem, context: RenderContext, settings: Settings): string | null {
        if (context.isPreview) {
            return super.render(item, context, settings);
        }

        const projectDir = getProjectDir(context);
        return projectDir ? super.render(item, withProjectDir(context, projectDir), settings) : null;
    }
}
