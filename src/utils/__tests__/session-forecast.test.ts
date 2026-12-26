import {
    describe,
    expect,
    it
} from 'vitest';

import type { BlockForecastMode } from '../../types/Settings';
import {
    forecastSessionUsage,
    type SessionUsageReading
} from '../session-forecast';

const MINUTE = 60 * 1000;

// 2026-10-08 at hh:mm UTC
function at(hours: number, minutes: number): number {
    return Date.UTC(2026, 9, 8, hours, minutes);
}

// The spec's worked examples: reset at 15:00, now 13:17, so 103 minutes are left
// and the lookback starts at 12:47.
const NOW = at(13, 17);
const RESET_AT = at(15, 0);

function forecast(readings: SessionUsageReading[], percent: number, nowMs = NOW, resetAtMs = RESET_AT, mode?: BlockForecastMode) {
    return forecastSessionUsage({ readings, nowMs, resetAtMs, percent, mode });
}

describe('forecastSessionUsage', () => {
    it('projects from the reading seen across the lookback start, as the bash script does', () => {
        const result = forecast([[at(12, 20), at(12, 52), 30], [at(12, 53), at(13, 17), 42]], 42);

        expect(result?.projectedPercent).toBeCloseTo(83.2, 6);
        expect(result?.limitInMs).toBeNull();
    });

    it('spreads a change across a gap with no renders evenly over the gap', () => {
        // 30% at 12:10, then nothing until 42% at 13:10: at 12:47, 37 of the gap's
        // 60 minutes have passed, so the estimate is 30 + 12 * 37/60 = 37.4%.
        const result = forecast([[at(11, 40), at(12, 10), 30], [at(13, 10), at(13, 17), 42]], 42);

        expect(result?.projectedPercent).toBeCloseTo(42 + (42 - 37.4) * 103 / 30, 6);
        expect(result?.limitInMs).toBeNull();
    });

    it('caps the projection at 100% and says when the limit comes first', () => {
        const result = forecast([[at(12, 20), at(12, 52), 45], [at(12, 53), at(13, 17), 61]], 61);

        // 16% in 30 minutes: 39% more takes 73.125 minutes, before the reset in 103.
        expect(result).toEqual({ currentPercent: 61, projectedPercent: 100, limitInMs: 4_387_500 });
    });

    it('lands exactly on 100% at the reset without a limit time', () => {
        // 15% in 30 minutes, 120 minutes left: 40 + 60 = 100, reached at the reset itself.
        const result = forecast([[at(12, 20), at(12, 52), 25]], 40, NOW, at(15, 17));

        expect(result).toEqual({ currentPercent: 40, projectedPercent: 100, limitInMs: null });
    });

    it('uses the whole window so far before the first reading', () => {
        // The window began at 10:00 at 0%: the line from there to 42% now gives
        // the whole-window average, the bash script's fallback.
        const result = forecast([], 42);

        expect(result?.projectedPercent).toBeCloseTo(42 + 42 * 103 / 197, 6);
        expect(result?.limitInMs).toBeNull();
    });

    it('starts at the window start in a window younger than 30 minutes', () => {
        // Window began 10:00, now 10:20: 10% in 20 minutes, 280 minutes left.
        const result = forecast([[at(10, 5), at(10, 20), 10]], 10, at(10, 20));

        expect(result).toEqual({ currentPercent: 10, projectedPercent: 100, limitInMs: 180 * MINUTE });
    });

    it('forecasts once the window is 10 minutes old', () => {
        expect(forecast([], 5, at(10, 10))).toEqual({ currentPercent: 5, projectedPercent: 100, limitInMs: 190 * MINUTE });
    });

    it('stays quiet in a window younger than 10 minutes', () => {
        expect(forecast([], 5, at(10, 10) - 1000)).toBeNull();
    });

    it.each([
        ['idle', [[at(12, 20), at(13, 17), 42]] as SessionUsageReading[], 42],
        ['falling', [[at(12, 20), at(12, 52), 50]] as SessionUsageReading[], 42],
        ['already at 100%', [[at(12, 20), at(12, 52), 90]] as SessionUsageReading[], 100]
    ])('stays quiet when usage is %s', (_label, readings, percent) => {
        expect(forecast(readings, percent)).toBeNull();
    });

    it.each([
        ['now', NOW],
        ['in the past', at(13, 0)]
    ])('stays quiet when the reset is %s', (_label, resetAtMs) => {
        expect(forecast([[at(12, 20), at(12, 52), 30]], 42, NOW, resetAtMs)).toBeNull();
    });

    it('ignores readings from a clock that has since moved back', () => {
        const result = forecast([
            [at(12, 20), at(12, 52), 30],
            [at(12, 53), at(13, 17), 42],
            [at(13, 30), at(13, 31), 99]
        ], 42);

        expect(result?.projectedPercent).toBeCloseTo(83.2, 6);
    });

    // Usage never falls within a window, so a lower percent is an idle session's,
    // from before the latest reading another session saw.
    it('goes from the latest reading when the percent given is behind it', () => {
        const result = forecast([[at(12, 20), at(12, 52), 30], [at(12, 53), at(13, 16), 42]], 35);

        expect(result?.currentPercent).toBe(42);
        expect(result?.projectedPercent).toBeCloseTo(83.2, 6);
        expect(result?.limitInMs).toBeNull();
    });

    it('treats a last-seen time past now as now', () => {
        const result = forecast([[at(12, 20), at(13, 40), 30]], 42);

        expect(result?.projectedPercent).toBeCloseTo(83.2, 6);
    });
});

describe('forecastSessionUsage in trapezoid mode', () => {
    function trapezoid(readings: SessionUsageReading[], percent: number, nowMs = NOW, resetAtMs = RESET_AT) {
        return forecast(readings, percent, nowMs, resetAtMs, 'trapezoid');
    }

    // 10% until a burst to 40% this many minutes ago, and nothing since
    function burst(minutesAgo: number): SessionUsageReading[] {
        const burstAt = NOW - minutesAgo * MINUTE;
        return [[at(11, 0), burstAt, 10], [burstAt, NOW, 40]];
    }

    it('matches a steady pace', () => {
        // 0.2% a minute since 10:00, with 103 minutes left
        expect(trapezoid([], 39.4)?.projectedPercent).toBeCloseTo(60, 6);
    });

    it('keeps the timer hidden when a fractional taper average puts the limit exactly at reset', () => {
        // The taper averages 18.4%, so the remaining 72% takes exactly 225 minutes.
        const readings: SessionUsageReading[] = [
            [at(10, 40), at(10, 45), 18],
            [at(10, 47), at(10, 50), 19]
        ];
        const nowMs = at(11, 15);

        expect(trapezoid(readings, 28, nowMs)?.limitInMs).toBeNull();
        expect(trapezoid(readings, 28, nowMs, RESET_AT + 1)?.limitInMs).toBeCloseTo(225 * MINUTE, 6);
    });

    it.each([10, 17, 25])('uses the whole-window average, as standard does, %i minutes in', (minutes) => {
        const nowMs = at(10, minutes);
        const readings: SessionUsageReading[] = [[at(10, 5), at(10, 8), 1]];

        expect(trapezoid(readings, 2, nowMs)).toEqual(forecast(readings, 2, nowMs));
        expect(trapezoid(readings, 2, nowMs)?.projectedPercent).toBeCloseTo(2 + 2 * (300 - minutes) / minutes, 6);
    });

    it.each([26, 30, 34, 35, 36])('matches a steady pace from the window start %i minutes in', (minutes) => {
        // 0.1% a minute lands on 30% after 300 minutes
        expect(trapezoid([], minutes / 10, at(10, minutes))?.projectedPercent).toBeCloseTo(30, 6);
    });

    it('weights an uneven start by the time the window has had', () => {
        // 4% at once 28 minutes ago counts 70%. The 30 minutes so far weigh
        // 25 + 5 - 25/20 = 28.75 minutes.
        const result = trapezoid([[at(10, 0), at(10, 2), 0], [at(10, 2), at(10, 30), 4]], 4, at(10, 30));

        expect(result?.projectedPercent).toBeCloseTo(4 + 2.8 * 270 / 28.75, 6);
    });

    it.each([
        [20, 1],
        [25, 1],
        [28, 0.7],
        [30, 0.5],
        [34, 0.1]
    ])('counts a burst from %i minutes ago at %f of its size', (minutesAgo, weight) => {
        // Far enough from the reset to tell the weights apart, near enough not to cap
        expect(trapezoid(burst(minutesAgo), 40, NOW, NOW + 50 * MINUTE)?.projectedPercent).toBeCloseTo(40 + 30 * weight * 50 / 30, 6);
    });

    it('has nothing left of a burst from 35 minutes ago', () => {
        expect(trapezoid(burst(35), 40)).toBeNull();
    });

    it('fades a burst standard mode drops at once', () => {
        expect(forecast(burst(29), 40)?.projectedPercent).toBe(100);
        expect(forecast(burst(30), 40)).toBeNull();
        expect(trapezoid(burst(30), 40)?.projectedPercent).toBeCloseTo(40 + 15 * 103 / 30, 6);
    });

    it('says when the limit comes first', () => {
        // 30% in the last 25 minutes: 60% more takes 60 minutes
        expect(trapezoid(burst(20), 40)).toEqual({ currentPercent: 40, projectedPercent: 100, limitInMs: 60 * MINUTE });
    });

    it('spreads a change across a gap with no renders evenly over the gap', () => {
        // The line from 30% at 12:10 to 42% at 13:10 averages 37.4% over 12:42-12:52
        const result = trapezoid([[at(11, 40), at(12, 10), 30], [at(13, 10), at(13, 17), 42]], 42);

        expect(result?.projectedPercent).toBeCloseTo(42 + (42 - 37.4) * 103 / 30, 6);
    });

    it('stays quiet when idle, at 100%, or in a window younger than 10 minutes', () => {
        expect(trapezoid([[at(12, 20), at(13, 17), 42]], 42)).toBeNull();
        expect(trapezoid([[at(12, 20), at(12, 52), 90]], 100)).toBeNull();
        expect(trapezoid([], 5, at(10, 10) - 1000)).toBeNull();
    });

    it('ignores readings from a clock that has since moved back', () => {
        const result = trapezoid([
            [at(12, 20), at(12, 52), 30],
            [at(12, 53), at(13, 17), 42],
            [at(13, 30), at(13, 31), 99]
        ], 42);

        expect(result?.projectedPercent).toBeCloseTo(83.2, 6);
    });

    it('goes from the latest reading when the percent given is behind it', () => {
        const result = trapezoid([[at(12, 20), at(12, 52), 30], [at(12, 53), at(13, 16), 42]], 35);

        expect(result?.currentPercent).toBe(42);
        expect(result?.projectedPercent).toBeCloseTo(83.2, 6);
    });

    it('is off unless asked for', () => {
        const standard = forecast(burst(28), 40, NOW, NOW + 50 * MINUTE, 'standard');

        expect(forecast(burst(28), 40, NOW, NOW + 50 * MINUTE)).toEqual(standard);
        expect(standard?.projectedPercent).toBe(90);
    });
});
