import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi
} from 'vitest';

import type { RenderContext } from '../../types';
import { DEFAULT_SETTINGS } from '../../types/Settings';
import type { WidgetItem } from '../../types/Widget';
import * as usage from '../../utils/usage';
import { ContextBarWidget } from '../ContextBar';
import { ContextLengthWidget } from '../ContextLength';
import { ContextWindowWidget } from '../ContextWindow';

describe('ContextBarWidget', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        vi.spyOn(usage, 'makeUsageProgressBar').mockImplementation((percent: number, width = 15) => `[bar:${percent.toFixed(1)}:${width}]`);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('renders from context_window data when available', () => {
        const context: RenderContext = {
            data: {
                context_window: {
                    context_window_size: 200000,
                    current_usage: {
                        input_tokens: 20000,
                        output_tokens: 10000,
                        cache_creation_input_tokens: 5000,
                        cache_read_input_tokens: 5000
                    }
                }
            }
        };
        const widget = new ContextBarWidget();

        expect(widget.render({ id: 'ctx', type: 'context-bar' }, context, DEFAULT_SETTINGS)).toBe('Context: [bar:15.0:16] 30k/200k (15%)');
    });

    it('falls back to token metrics and model context size', () => {
        const context: RenderContext = {
            data: { model: { id: 'claude-3-5-sonnet-20241022' } },
            tokenMetrics: {
                inputTokens: 0,
                outputTokens: 0,
                cachedTokens: 0,
                totalTokens: 0,
                contextLength: 50000
            }
        };
        const widget = new ContextBarWidget();

        expect(widget.render({ id: 'ctx', type: 'context-bar' }, context, DEFAULT_SETTINGS)).toBe('Context: [bar:25.0:16] 50k/200k (25%)');
    });

    it('uses 1M context label model IDs in fallback mode', () => {
        const context: RenderContext = {
            data: { model: { id: 'Opus 4.6 (1M context)' } },
            tokenMetrics: {
                inputTokens: 0,
                outputTokens: 0,
                cachedTokens: 0,
                totalTokens: 0,
                contextLength: 50000
            }
        };
        const widget = new ContextBarWidget();

        expect(widget.render({ id: 'ctx', type: 'context-bar' }, context, DEFAULT_SETTINGS)).toBe('Context: [bar:5.0:16] 50k/1.0M (5%)');
    });

    it('uses 1M in parentheses model IDs in fallback mode', () => {
        const context: RenderContext = {
            data: { model: { id: 'Opus 4.6 (1M)' } },
            tokenMetrics: {
                inputTokens: 0,
                outputTokens: 0,
                cachedTokens: 0,
                totalTokens: 0,
                contextLength: 50000
            }
        };
        const widget = new ContextBarWidget();

        expect(widget.render({ id: 'ctx', type: 'context-bar' }, context, DEFAULT_SETTINGS)).toBe('Context: [bar:5.0:16] 50k/1.0M (5%)');
    });

    it('clamps usage percentage to 100 when context length exceeds total', () => {
        const context: RenderContext = {
            data: {
                context_window: {
                    context_window_size: 200000,
                    current_usage: {
                        input_tokens: 250000,
                        output_tokens: 50000,
                        cache_creation_input_tokens: 0,
                        cache_read_input_tokens: 0
                    }
                }
            }
        };
        const widget = new ContextBarWidget();

        expect(widget.render({ id: 'ctx', type: 'context-bar' }, context, DEFAULT_SETTINGS)).toBe('Context: [bar:100.0:16] 250k/200k (100%)');
    });

    it('supports raw mode without context label', () => {
        const context: RenderContext = {
            data: {
                context_window: {
                    context_window_size: 200000,
                    current_usage: {
                        input_tokens: 5000,
                        output_tokens: 5000,
                        cache_creation_input_tokens: 0,
                        cache_read_input_tokens: 0
                    }
                }
            }
        };
        const widget = new ContextBarWidget();

        expect(widget.render({ id: 'ctx', type: 'context-bar', rawValue: true }, context, DEFAULT_SETTINGS)).toBe('[bar:2.5:16] 5k/200k (3%)');
    });

    it('renders long progress bar mode when configured', () => {
        const context: RenderContext = {
            data: {
                context_window: {
                    context_window_size: 200000,
                    current_usage: {
                        input_tokens: 20000,
                        output_tokens: 10000,
                        cache_creation_input_tokens: 5000,
                        cache_read_input_tokens: 5000
                    }
                }
            }
        };
        const widget = new ContextBarWidget();

        expect(widget.render({
            id: 'ctx',
            type: 'context-bar',
            metadata: { display: 'progress' }
        }, context, DEFAULT_SETTINGS)).toBe('Context: [bar:15.0:32] 30k/200k (15%)');
    });

    it('cycles display modes in the expected order', () => {
        const widget = new ContextBarWidget();
        const base: WidgetItem = { id: 'ctx', type: 'context-bar' };

        const first = widget.handleEditorAction('toggle-progress', base);
        const second = widget.handleEditorAction('toggle-progress', first ?? base);
        const third = widget.handleEditorAction('toggle-progress', second ?? base);
        const fourth = widget.handleEditorAction('toggle-progress', third ?? base);
        const fifth = widget.handleEditorAction('toggle-progress', fourth ?? base);

        expect(first?.metadata?.display).toBe('progress');
        expect(second?.metadata?.display).toBe('slider');
        expect(third?.metadata?.display).toBe('slider-only');
        expect(fourth?.metadata?.display).toBe('line');
        expect(fifth?.metadata?.display).toBe('progress-short');
    });

    it('renders a thin line bar in line mode', () => {
        const context: RenderContext = {
            data: {
                context_window: {
                    context_window_size: 200000,
                    current_usage: {
                        input_tokens: 20000,
                        output_tokens: 10000,
                        cache_creation_input_tokens: 5000,
                        cache_read_input_tokens: 5000
                    }
                }
            }
        };
        const item: WidgetItem = { id: 'ctx', type: 'context-bar', metadata: { display: 'line' } };
        const widget = new ContextBarWidget();

        expect(widget.render(item, context, DEFAULT_SETTINGS)).toBe(`Context: ${'━'.repeat(2)}${'─'.repeat(14)} 30k/200k (15%)`);
        expect(widget.getEditorDisplay(item).modifierText).toBe('(line bar)');
    });

    describe('compact window mode', () => {
        const compactItem: WidgetItem = { id: 'ctx', type: 'context-bar', metadata: { compactWindow: 'true' } };

        function render(item: WidgetItem, inputTokens: number, usedPercentage: number | null, windowSize = 1000000): string | null {
            const context: RenderContext = {
                data: {
                    context_window: {
                        context_window_size: windowSize,
                        used_percentage: usedPercentage,
                        current_usage: {
                            input_tokens: inputTokens,
                            output_tokens: 1000,
                            cache_creation_input_tokens: 0,
                            cache_read_input_tokens: 0
                        }
                    }
                }
            };
            return new ContextBarWidget().render(item, context, DEFAULT_SETTINGS);
        }

        it('keeps measuring against the full window by default', () => {
            expect(render({ id: 'ctx', type: 'context-bar' }, 200000, 50)).toBe('Context: [bar:20.0:16] 200k/1.0M (20%)');
        });

        it('measures against the auto-compact window behind the reported percentage', () => {
            expect(render(compactItem, 200000, 50)).toBe('Context: [bar:50.0:16] 200k/400k (50%)');
        });

        it.each([
            [42000, 10, '400k'],
            [187000, 47, '400k'],
            [367000, 92, '400k'],
            [187000, 46, '400k'],
            [125000, 50, '250k'],
            [190000, 50, '380k']
        ])('does not let percentage rounding move the total (%i tokens at %i%%)', (tokens, percent, total) => {
            expect(render(compactItem, tokens, percent)).toContain(`/${total} (${percent}%)`);
        });

        it.each([[30000, 8], [420000, 100]])('omits the total when the percentage cannot give it (%i tokens at %i%%)', (tokens, percent) => {
            expect(render(compactItem, tokens, percent)).toBe(`Context: [bar:${percent}.0:16] ${tokens / 1000}k (${percent}%)`);
        });

        it('shows the full window when the reported percentage is measured against it', () => {
            expect(render(compactItem, 200000, 20)).toBe('Context: [bar:20.0:16] 200k/1.0M (20%)');
            expect(render(compactItem, 98000, 49, 200000)).toBe('Context: [bar:49.0:16] 98k/200k (49%)');
        });

        it('falls back to the full window without a reported percentage', () => {
            expect(render(compactItem, 200000, null)).toBe('Context: [bar:20.0:16] 200k/1.0M (20%)');
            expect(render(compactItem, 30000, null)).toBe('Context: [bar:3.0:16] 30k/1.0M (3%)');
        });

        it('lets the context window override take precedence', () => {
            vi.stubEnv('CCSTATUSLINE_CONTEXT_WINDOW_SIZE', '500k');
            try {
                expect(render(compactItem, 200000, 50)).toBe('Context: [bar:40.0:16] 200k/500k (40%)');
            } finally {
                vi.unstubAllEnvs();
            }
        });

        it('toggles from the editor alongside the display mode', () => {
            const widget = new ContextBarWidget();
            const on = widget.handleEditorAction('toggle-compact-window', { id: 'ctx', type: 'context-bar', metadata: { display: 'line' } });

            expect(on?.metadata).toEqual({ display: 'line', compactWindow: 'true' });
            expect(on && widget.getEditorDisplay(on).modifierText).toBe('(line bar, compact window)');
            expect(on && widget.handleEditorAction('toggle-compact-window', on)?.metadata?.compactWindow).toBe('false');
            expect(widget.getCustomKeybinds()).toContainEqual({ key: 'w', label: 'compact (w)indow', action: 'toggle-compact-window' });
        });
    });

    it('formats context preview samples with the selected styles', () => {
        const context: RenderContext = { isPreview: true };

        expect(new ContextLengthWidget().render({
            id: 'length',
            type: 'context-length',
            numberFormat: { style: 'whole' }
        }, context, DEFAULT_SETTINGS)).toBe('Ctx: 19k');
        expect(new ContextWindowWidget().render({
            id: 'window',
            type: 'context-window',
            numberFormat: { decimals: 2 }
        }, context, DEFAULT_SETTINGS)).toBe('Win: 200.00k');
        expect(new ContextBarWidget().render({
            id: 'bar',
            type: 'context-bar',
            numberFormat: { decimals: 2 }
        }, context, DEFAULT_SETTINGS)).toBe('Context: [bar:25.0:16] 50.00k/200.00k (25.00%)');
    });
});
