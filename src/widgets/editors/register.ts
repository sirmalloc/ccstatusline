import React from 'react';

import { registerWidgetEditors } from '../shared/editor-registry';
import { EffortColorsEditor } from '../shared/effort-colors-editor';
import { renderUsageLocaleEditor } from '../shared/locale-editor';
import { renderUsageTimezoneEditor } from '../shared/timezone-editor';

import { CurrentWorkingDirEditor } from './CurrentWorkingDirEditor';
import { CustomCommandEditor } from './CustomCommandEditor';
import { CustomSymbolEditor } from './CustomSymbolEditor';
import { CustomTextEditor } from './CustomTextEditor';
import { LinkEditor } from './LinkEditor';
import { MaxWidthEditor } from './MaxWidthEditor';
import { SkillsEditor } from './SkillsEditor';
import { SpeedWindowEditor } from './SpeedWindowEditor';
import { SymbolSlotsEditor } from './SymbolSlotsEditor';

registerWidgetEditors({
    renderSymbolSlotsEditor: (props, slots) => React.createElement(SymbolSlotsEditor, { ...props, slots }),
    renderMaxWidthEditor: props => React.createElement(MaxWidthEditor, props),
    renderSpeedWidgetEditor: props => React.createElement(SpeedWindowEditor, props),
    renderEffortColorsEditor: props => React.createElement(EffortColorsEditor, props),
    renderUsageLocaleEditor: props => renderUsageLocaleEditor(props),
    renderUsageTimezoneEditor: props => renderUsageTimezoneEditor(props),
    renderCurrentWorkingDirEditor: props => React.createElement(CurrentWorkingDirEditor, props),
    renderCustomCommandEditor: props => React.createElement(CustomCommandEditor, props),
    renderCustomSymbolEditor: props => React.createElement(CustomSymbolEditor, props),
    renderCustomTextEditor: props => React.createElement(CustomTextEditor, props),
    renderLinkEditor: props => React.createElement(LinkEditor, props),
    renderSkillsEditor: props => React.createElement(SkillsEditor, props)
});
