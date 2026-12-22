import type React from 'react';

import type { WidgetEditorProps } from '../../types/Widget';

export const LOCALE_EDITOR_ACTION = 'edit-locale';
export const TIMEZONE_EDITOR_ACTION = 'edit-timezone';
export const EDIT_LEVEL_COLORS_ACTION = 'edit-level-colors';

export interface RegisteredSymbolSlot {
    id: string;
    label: string;
    defaultSymbol: string;
}

export interface WidgetEditorRegistry {
    renderSymbolSlotsEditor: (props: WidgetEditorProps, slots: RegisteredSymbolSlot[]) => React.ReactElement;
    renderMaxWidthEditor: (props: WidgetEditorProps) => React.ReactElement;
    renderSpeedWidgetEditor: (props: WidgetEditorProps) => React.ReactElement;
    renderEffortColorsEditor: (props: WidgetEditorProps) => React.ReactElement;
    renderUsageLocaleEditor: (props: WidgetEditorProps) => React.ReactElement;
    renderUsageTimezoneEditor: (props: WidgetEditorProps) => React.ReactElement;
    renderCurrentWorkingDirEditor: (props: WidgetEditorProps) => React.ReactElement;
    renderCustomCommandEditor: (props: WidgetEditorProps) => React.ReactElement;
    renderCustomSymbolEditor: (props: WidgetEditorProps) => React.ReactElement;
    renderCustomTextEditor: (props: WidgetEditorProps) => React.ReactElement;
    renderLinkEditor: (props: WidgetEditorProps) => React.ReactElement;
    renderSkillsEditor: (props: WidgetEditorProps) => React.ReactElement;
}

let registeredEditors: WidgetEditorRegistry | null = null;

export function registerWidgetEditors(editors: WidgetEditorRegistry): void {
    registeredEditors = editors;
}

export function getWidgetEditors(): WidgetEditorRegistry {
    if (!registeredEditors) {
        throw new Error('Widget editors are not registered. Load TUI editors before calling renderEditor().');
    }
    return registeredEditors;
}
