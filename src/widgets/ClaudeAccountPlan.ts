import * as fs from 'node:fs';

import type { RenderContext } from '../types/RenderContext';
import type { Settings } from '../types/Settings';
import type {
    Widget,
    WidgetEditorDisplay,
    WidgetItem
} from '../types/Widget';
import { getClaudeJsonPath } from '../utils/claude-settings';

import { formatRawOrLabeledValue } from './shared/raw-or-labeled';

const LABEL = 'Plan: ';

// Claude Code maps organization_type to the subscription labels it shows in
// its UI. Unknown values pass through so a newly added type still renders.
const ORGANIZATION_TYPE_LABELS: Record<string, string> = {
    claude_max: 'Max',
    claude_pro: 'Pro',
    claude_enterprise: 'Enterprise',
    claude_team: 'Team'
};

interface ClaudeJson { oauthAccount?: { organizationType?: string } }

function formatOrganizationPlan(organizationType: string): string {
    return ORGANIZATION_TYPE_LABELS[organizationType] ?? organizationType;
}

function readClaudeJsonOrganizationType(): string | null {
    try {
        const content = fs.readFileSync(getClaudeJsonPath(), 'utf-8');
        const data = JSON.parse(content) as ClaudeJson;
        const organizationType = data.oauthAccount?.organizationType;

        return typeof organizationType === 'string' && organizationType.length > 0 ? organizationType : null;
    } catch {
        return null;
    }
}

export class ClaudeAccountPlanWidget implements Widget {
    getDefaultColor(): string { return 'blue'; }
    getDescription(): string { return 'Displays the plan of the currently logged-in Claude account'; }
    getDisplayName(): string { return 'Claude Account Plan'; }
    getCategory(): string { return 'Session'; }
    getLabelPrefix(): string { return LABEL; }
    getEditorDisplay(item: WidgetItem): WidgetEditorDisplay {
        return { displayText: this.getDisplayName() };
    }

    render(item: WidgetItem, context: RenderContext, settings: Settings): string | null {
        if (context.isPreview) {
            return formatRawOrLabeledValue(item, this.getLabelPrefix(), 'Max');
        }

        // .claude.json's oauthAccount is written at login and can still name a
        // previous account after the credentials change (#538). A failed
        // lookup for an existing login must not fall back to that snapshot.
        if (context.accountEmail?.status === 'unavailable') {
            return null;
        }
        const organizationType = context.accountEmail?.status === 'available'
            ? context.accountEmail.organizationType
            : readClaudeJsonOrganizationType();
        if (organizationType === null) {
            return null;
        }

        return formatRawOrLabeledValue(item, this.getLabelPrefix(), formatOrganizationPlan(organizationType));
    }

    supportsRawValue(): boolean { return true; }
    supportsColors(item: WidgetItem): boolean { return true; }
}
