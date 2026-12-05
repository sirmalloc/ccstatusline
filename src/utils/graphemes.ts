const segmenter = 'Segmenter' in Intl ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

// Kept free of ink/React so the status line render path can split text into
// whole graphemes without loading the TUI.
export function getGraphemes(str: string): string[] {
    if (segmenter) {
        return Array.from(segmenter.segment(str), seg => seg.segment);
    }
    // Fallback to simple character array (won't handle complex emojis perfectly)
    return Array.from(str);
}
