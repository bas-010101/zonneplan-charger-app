import { describe, expect, it } from 'vitest';
import { kw, slotRanges, isCharging, historyTotals } from '../../src/view/laden-view';

describe('laden-view', () => {
  it('merges adjacent quarters into Dutch time ranges', () => {
    const q = (h: string, m1: string, m2: string) => ({ start: `2026-12-19T${h}:${m1}:00Z`, end: `2026-12-19T${h}:${m2}:00Z`, price: 1 });
    expect(slotRanges([q('01', '15', '30'), q('01', '00', '15'), q('03', '00', '15')])).toEqual(['02:00–02:30', '04:00–04:15']);
  });
  it('formats power with a decimal comma', () => {
    expect(kw(4140)).toBe('4,1 kW');
    expect(kw(null)).toBe('–');
  });
});

describe('solarPeakText', () => {
  it('names today or tomorrow with the Dutch time', async () => {
    const { solarPeakText } = await import('../../src/view/laden-view');
    const now = new Date('2026-12-19T09:00:00Z');
    expect(solarPeakText(1800, '2026-12-20T12:30:00Z', now)).toBe('Piek 1,8 kW morgen 13:30');
    expect(solarPeakText(1600, '2026-12-19T11:00:00Z', now)).toBe('Piek 1,6 kW vandaag 12:00');
    expect(solarPeakText(null, null, now)).toBeNull();
  });
});

describe('isCharging', () => {
  const view = (chargerMode: string | null, chargePowerW: number | null, connected = true) => ({ connected, readings: { chargerMode, chargePowerW } });
  it('follows the Zaptec mode or the power drawn', () => {
    expect(isCharging(view('connected_charging', 0))).toBe(true);
    expect(isCharging(view('connected_requesting', 4100))).toBe(true);
    expect(isCharging(view('connected_finished', 0))).toBe(false);
    expect(isCharging(view('connected_charging', 0, false))).toBe(false);
  });
});

describe('historyTotals', () => {
  it('adds up the last days only', () => {
    const now = new Date('2026-12-30T12:00:00Z');
    const items = [
      { end: '2026-12-29T07:00:00Z', kwh: 10, solarKwh: 2, costEur: 1.5, directCostEur: 2.5 },
      { end: '2026-11-01T07:00:00Z', kwh: 10, solarKwh: 0, costEur: 3, directCostEur: 3 }
    ];
    expect(historyTotals(items, now, 30)).toEqual({ count: 1, kwh: 10, solarKwh: 2, costEur: 1.5, savedEur: 1 });
  });
});
