import type { Settings } from '../types/Settings';
import { DEFAULT_SETTINGS } from '../types/Settings';
import type {
    Widget,
    WidgetItem,
    WidgetItemType
} from '../types/Widget';
import { startsWithCompactLabel } from '../widgets/shared/raw-or-labeled';

import { getVisibleText } from './ansi';
import {
    filterFuzzySearchRecords,
    type FuzzySearchRecord
} from './fuzzy';
import {
    LAYOUT_WIDGET_MANIFEST,
    WIDGET_MANIFEST
} from './widget-manifest';

export { getMatchSegments } from './fuzzy';

// Create widget registry
const widgetRegistry = new Map<WidgetItemType, Widget>(
    WIDGET_MANIFEST.map((entry): [WidgetItemType, Widget] => [entry.type, entry.create()])
);
const layoutWidgetTypes = new Set<WidgetItemType>(LAYOUT_WIDGET_MANIFEST.map(entry => entry.type));

export const LEGACY_WIDGET_TYPE_ALIASES: Record<string, WidgetItemType> = { 'git-pr': 'git-review' };

export function resolveLegacyWidgetType(type: WidgetItemType): WidgetItemType {
    return LEGACY_WIDGET_TYPE_ALIASES[type] ?? type;
}

export function upgradeLegacyWidgetTypes(lines: WidgetItem[][]): WidgetItem[][] {
    return lines.map(line => line.map((item) => {
        const resolved = resolveLegacyWidgetType(item.type);
        return resolved === item.type ? item : { ...item, type: resolved };
    }));
}

export function getWidget(type: WidgetItemType): Widget | null {
    return widgetRegistry.get(resolveLegacyWidgetType(type)) ?? null;
}

/**
 * True when the item's rendered output carries its own ANSI foreground codes
 * (e.g. custom-command with preserve colors, Claude Status with history), so
 * the renderer must not layer theme/item foreground colors on top of it unless
 * a global foreground override is active.
 */
export function widgetPreservesColors(item: WidgetItem): boolean {
    return getWidget(item.type)?.preservesRenderedColors?.(item) ?? false;
}

/**
 * True when the item's rendered output colors some runs of its text itself
 * (e.g. Thinking Effort's level colors), so the renderer colors the rest around
 * them instead of over them.
 */
export function widgetColorsOnlyItsRuns(item: WidgetItem): boolean {
    return getWidget(item.type)?.colorsOnlyItsRuns?.(item) ?? false;
}

export function getAllWidgetTypes(settings: Settings): WidgetItemType[] {
    const allTypes = WIDGET_MANIFEST.map(entry => entry.type);

    // Add separator types based on settings
    if (!settings.powerline.enabled && !settings.defaultSeparator) {
        allTypes.push('separator');
    }
    allTypes.push('flex-separator');

    return allTypes;
}

export interface WidgetCatalogEntry {
    type: WidgetItemType;
    displayName: string;
    description: string;
    category: string;
    searchText: string;
}

const layoutCatalogEntries = new Map<WidgetItemType, WidgetCatalogEntry>(
    LAYOUT_WIDGET_MANIFEST.map((entry): [WidgetItemType, WidgetCatalogEntry] => [
        entry.type,
        {
            type: entry.type,
            displayName: entry.displayName,
            description: entry.description,
            category: entry.category,
            searchText: `${entry.displayName} ${entry.description} ${entry.type}`.toLowerCase()
        }
    ])
);

function getLayoutCatalogEntry(type: WidgetItemType): WidgetCatalogEntry | null {
    return layoutCatalogEntries.get(type) ?? null;
}

export function getWidgetCatalog(settings: Settings): WidgetCatalogEntry[] {
    return getAllWidgetTypes(settings).map((type) => {
        const layoutEntry = getLayoutCatalogEntry(type);
        if (layoutEntry) {
            return layoutEntry;
        }

        const widget = getWidget(type);
        const displayName = widget?.getDisplayName() ?? type;
        const description = widget?.getDescription() ?? `Unknown widget: ${type}`;
        const category = widget?.getCategory() ?? 'Other';

        return {
            type,
            displayName,
            description,
            category,
            searchText: `${displayName} ${description} ${type}`.toLowerCase()
        };
    });
}

export function getWidgetCatalogCategories(catalog: WidgetCatalogEntry[]): string[] {
    const categories = new Set<string>();

    for (const entry of catalog) {
        categories.add(entry.category);
    }

    return Array.from(categories);
}

export function filterWidgetCatalog(catalog: WidgetCatalogEntry[], category: string, query: string): WidgetCatalogEntry[] {
    const categoryFiltered = category === 'All'
        ? [...catalog]
        : catalog.filter(entry => entry.category === category);

    const records: FuzzySearchRecord<WidgetCatalogEntry>[] = categoryFiltered.map(entry => ({
        item: entry,
        name: entry.displayName,
        type: entry.type,
        description: entry.description,
        searchText: entry.searchText,
        sortText: entry.displayName,
        secondarySortText: entry.type
    }));

    return filterFuzzySearchRecords(records, query);
}

export function isKnownWidgetType(type: string): boolean {
    const resolved = resolveLegacyWidgetType(type);
    return widgetRegistry.has(resolved)
        || layoutWidgetTypes.has(resolved);
}

// A widget is compact-label capable when a preview render opens with a label
// that has a compact preset; the TUI only offers the (j) keybind for those.
// The scan touches every registered widget, so it runs once and is cached —
// preview renders are static and cheap. ponytail: preview-probe heuristic;
// if a widget ever stops emitting its label first in preview output it drops
// out of the keybind, and the fix is an explicit capability flag per widget.
let compactLabelCapableTypes: Set<WidgetItemType> | null = null;

export function getCompactLabelCapableTypes(): Set<WidgetItemType> {
    if (compactLabelCapableTypes === null) {
        const capable = new Set<WidgetItemType>();
        for (const entry of WIDGET_MANIFEST) {
            const widget = widgetRegistry.get(entry.type);
            if (!widget) {
                continue;
            }
            try {
                const probeItem: WidgetItem = { id: 'compact-label-probe', type: entry.type };
                const output = widget.render(probeItem, { isPreview: true }, DEFAULT_SETTINGS);
                if (output && startsWithCompactLabel(getVisibleText(output))) {
                    capable.add(entry.type);
                }
            } catch {
                // A widget that cannot render without live data is simply not
                // compact-label capable.
            }
        }
        compactLabelCapableTypes = capable;
    }
    return compactLabelCapableTypes;
}
