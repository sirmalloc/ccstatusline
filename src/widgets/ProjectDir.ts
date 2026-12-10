import type { RenderContext } from '../types/RenderContext';
import type { Settings } from '../types/Settings';
import type { WidgetItem } from '../types/Widget';

import { CurrentWorkingDirWidget } from './CurrentWorkingDir';
import {
    getProjectDir,
    withProjectDir
} from './shared/project-dir';

export class ProjectDirWidget extends CurrentWorkingDirWidget {
    override getDescription(): string { return 'Shows the directory the session started in, which stays put when the session changes directory'; }
    override getDisplayName(): string { return 'Project Dir'; }
    override getLabelPrefix(): string { return 'project: '; }

    override render(item: WidgetItem, context: RenderContext, settings: Settings): string | null {
        if (context.isPreview) {
            return super.render(item, context, settings);
        }

        const projectDir = getProjectDir(context);
        return projectDir ? super.render(item, withProjectDir(context, projectDir), settings) : null;
    }
}
