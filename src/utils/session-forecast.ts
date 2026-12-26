import type { SessionForecast } from '../types/SessionForecast';
import type { BlockForecastMode } from '../types/Settings';

/** One session percent, from the first to the last render that saw it. */
export type SessionUsageReading = [firstSeenMs: number, lastSeenMs: number, percent: number];

export interface SessionForecastInput {
    readings: SessionUsageReading[];
    nowMs: number;
    resetAtMs: number;
    /** This session's used percent, 0-100. A higher reading wins: see getCurrentPercent. */
    percent: number;
    /** How recent usage is weighted; standard when omitted. */
    mode?: BlockForecastMode;
}

const SESSION_WINDOW_MS = 5 * 60 * 60 * 1000;
// Standard mode measures the pace over this much recent time.
const LOOKBACK_MS = 30 * 60 * 1000;
// Trapezoid mode counts usage from the last 25 minutes in full, and less and
// less of it from there back to 35 minutes ago. The weights add up to the same
// 30 minutes, but a burst fades out of the pace instead of dropping out at once.
const TRAPEZOID_FLAT_MS = 25 * 60 * 1000;
const TRAPEZOID_END_MS = 35 * 60 * 1000;
// How far back any mode looks. History covers it whichever mode is on, so
// switching modes takes effect right away.
export const HISTORY_LOOKBACK_MS = Math.max(LOOKBACK_MS, TRAPEZOID_END_MS);
// Too little time to trust a pace; only a window's first minutes are this short.
const MIN_SPAN_MS = 10 * 60 * 1000;
// Readings this far past now come from a clock that has since moved back.
export const FUTURE_TOLERANCE_MS = 60 * 1000;

interface KnownPoint {
    timeMs: number;
    percent: number;
}

// Every moment the percent is known: the window's start (always 0%), each
// reading's first and last sighting, and now.
function getKnownPoints({ readings, nowMs, resetAtMs, percent }: SessionForecastInput): KnownPoint[] {
    const windowStartMs = resetAtMs - SESSION_WINDOW_MS;
    const points: KnownPoint[] = [{ timeMs: windowStartMs, percent: 0 }];

    for (const [firstSeenMs, lastSeenMs, readingPercent] of readings) {
        if (firstSeenMs > nowMs + FUTURE_TOLERANCE_MS) {
            continue;
        }

        for (const timeMs of [firstSeenMs, Math.min(lastSeenMs, nowMs)]) {
            if (timeMs >= windowStartMs) {
                points.push({ timeMs, percent: readingPercent });
            }
        }
    }

    points.push({ timeMs: nowMs, percent });
    return points.sort((a, b) => a.timeMs - b.timeMs);
}

// Usage never falls within a window, so a percent under a reading already seen
// is an idle session's, from its own last response before another session of
// the account saw that reading.
function getCurrentPercent({ readings, nowMs, percent }: SessionForecastInput): number {
    const seenPercents = readings
        .filter(([firstSeenMs]) => firstSeenMs <= nowMs + FUTURE_TOLERANCE_MS)
        .map(([, , readingPercent]) => readingPercent);
    return Math.max(percent, ...seenPercents);
}

// The percent at timeMs on the straight line between the known points either
// side of it: a reading's own percent while it was being seen, and a change
// across a gap with no renders spread evenly over the gap.
function percentAt(points: KnownPoint[], timeMs: number): number {
    let before: KnownPoint | undefined;
    for (const point of points) {
        if (point.timeMs > timeMs && before) {
            return before.percent + (point.percent - before.percent) * (timeMs - before.timeMs) / (point.timeMs - before.timeMs);
        }
        before = point;
    }

    return before?.percent ?? 0;
}

// The area under the straight lines between the known points, from fromMs to toMs
function integratePercent(points: KnownPoint[], fromMs: number, toMs: number): number {
    let area = 0;
    let before: KnownPoint | undefined;
    for (const point of points) {
        if (before && point.timeMs > before.timeMs) {
            const startMs = Math.max(before.timeMs, fromMs);
            const endMs = Math.min(point.timeMs, toMs);
            if (endMs > startMs) {
                const slope = (point.percent - before.percent) / (point.timeMs - before.timeMs);
                const middlePercent = before.percent + slope * ((startMs + endMs) / 2 - before.timeMs);
                area += middlePercent * (endMs - startMs);
            }
        }
        before = point;
    }

    return area;
}

interface Pace {
    rise: number;
    spanMs: number;
}

function getStandardPace(points: KnownPoint[], percent: number, nowMs: number, windowStartMs: number): Pace {
    const startMs = Math.max(nowMs - LOOKBACK_MS, windowStartMs);
    return { rise: percent - percentAt(points, startMs), spanMs: nowMs - startMs };
}

// Weighting each increase by its age comes out as the current percent minus the
// average percent over the taper. A window younger than the taper's end has no
// usage for the missing part, so its span is the weight of the time it does have.
function getTrapezoidPace(points: KnownPoint[], percent: number, nowMs: number, windowStartMs: number): Pace {
    const elapsedMs = nowMs - windowStartMs;
    if (elapsedMs <= TRAPEZOID_FLAT_MS) {
        return { rise: percent, spanMs: elapsedMs };
    }

    const taperMs = TRAPEZOID_END_MS - TRAPEZOID_FLAT_MS;
    const taperStartMs = Math.max(nowMs - TRAPEZOID_END_MS, windowStartMs);
    const taperEndMs = nowMs - TRAPEZOID_FLAT_MS;
    const taperedMs = taperEndMs - taperStartMs;
    return {
        rise: percent - integratePercent(points, taperStartMs, taperEndMs) / taperMs,
        spanMs: TRAPEZOID_FLAT_MS + taperedMs - taperedMs ** 2 / (2 * taperMs)
    };
}

/** Where the 5-hour window's usage is heading at the recent pace, or null with nothing to say. */
export function forecastSessionUsage(input: SessionForecastInput): SessionForecast | null {
    const { nowMs, resetAtMs } = input;
    const percent = getCurrentPercent(input);
    const leftMs = resetAtMs - nowMs;
    if (leftMs <= 0 || percent >= 100) {
        return null;
    }

    const windowStartMs = resetAtMs - SESSION_WINDOW_MS;
    if (nowMs - windowStartMs < MIN_SPAN_MS) {
        return null;
    }

    const getPace = input.mode === 'trapezoid' ? getTrapezoidPace : getStandardPace;
    const { rise, spanMs } = getPace(getKnownPoints({ ...input, percent }), percent, nowMs, windowStartMs);
    if (rise <= 0) {
        return null;
    }

    // Multiplying before dividing keeps whole-number inputs exact.
    const projectedPercent = percent + rise * leftMs / spanMs;
    const msToLimit = (100 - percent) * spanMs / rise;
    return {
        currentPercent: percent,
        projectedPercent: Math.min(100, projectedPercent),
        // Compare at clock precision so a fractional rise can't put a tie just before reset.
        limitInMs: Math.round(msToLimit) < leftMs ? msToLimit : null
    };
}
