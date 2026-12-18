import { describe, expect, it } from 'vitest';
import { kw, slotRanges } from '../../src/view/laden-view';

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
