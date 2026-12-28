import type { RenderContext } from '../types/RenderContext';
import type { Settings } from '../types/Settings';
import type {
    HideableState,
    Widget,
    WidgetEditorDisplay,
    WidgetItem
} from '../types/Widget';
import {
    getCachedClaudeMemStatus,
    resolveClaudeMemProject
} from '../utils/claude-mem-cache';

import { isHidden } from './shared/hideable';
import { formatRawOrLabeledValue } from './shared/raw-or-labeled';

const LABEL = 'CMEM: ';
const OFFLINE_HIDEABLE_STATE: HideableState = {
    key: 'offline',
    label: 'when Claude-Mem worker is offline'
};

export interface ClaudeMemWidgetDeps {
    getCachedClaudeMemStatus: typeof getCachedClaudeMemStatus;
    resolveClaudeMemProject: typeof resolveClaudeMemProject;
}

const DEFAULT_DEPS: ClaudeMemWidgetDeps = {
    getCachedClaudeMemStatus,
    resolveClaudeMemProject
};

export class ClaudeMemWidget implements Widget {
    constructor(private readonly deps: ClaudeMemWidgetDeps = DEFAULT_DEPS) {}

    getDefaultColor(): string {
        return 'cyan';
    }

    getDescription(): string {
        return 'Shows local Claude-Mem worker status and project observation count';
    }

    getDisplayName(): string {
        return 'Claude-Mem';
    }

    getCategory(): string {
        return 'Core';
    }

    getLabelPrefix(): string {
        return LABEL;
    }

    getEditorDisplay(_item: WidgetItem): WidgetEditorDisplay {
        return { displayText: this.getDisplayName() };
    }

    getHideableStates(): HideableState[] {
        return [OFFLINE_HIDEABLE_STATE];
    }

    render(
        item: WidgetItem,
        context: RenderContext,
        _settings: Settings
    ): string | null {
        if (context.isPreview) {
            return formatRawOrLabeledValue(item, this.getLabelPrefix(), 'ok (12)');
        }

        const explicitProject = item.metadata?.project;
        const project = this.deps.resolveClaudeMemProject(context.data, explicitProject) ?? undefined;
        const data = context.claudeMemData !== undefined
            ? context.claudeMemData
            : this.deps.getCachedClaudeMemStatus({ project });

        if (!data || data.status === 'offline') {
            if (isHidden(item, OFFLINE_HIDEABLE_STATE.key)) {
                return null;
            }
            return formatRawOrLabeledValue(item, this.getLabelPrefix(), 'offline');
        }

        const value = data.observationCount !== undefined
            ? `ok (${data.observationCount})`
            : 'ok';

        return formatRawOrLabeledValue(item, this.getLabelPrefix(), value);
    }

    supportsRawValue(): boolean {
        return true;
    }

    supportsColors(_item: WidgetItem): boolean {
        return true;
    }
}
