import { LaadSlot } from '../services/api-client';

const TIME = new Intl.DateTimeFormat('nl-NL', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Amsterdam' });

/** Adjacent quarters merged into "01:00–02:30" blocks */
export function slotRanges(slots: LaadSlot[]): string[] {
  const sorted = [...slots].sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  const ranges: { start: string; end: string }[] = [];
  for (const slot of sorted) {
    const last = ranges[ranges.length - 1];
    if (last && Date.parse(last.end) === Date.parse(slot.start)) last.end = slot.end;
    else ranges.push({ start: slot.start, end: slot.end });
  }
  return ranges.map((r) => `${TIME.format(new Date(r.start))}–${TIME.format(new Date(r.end))}`);
}

/** "4,1 kW" with a Dutch decimal comma */
export function kw(watts: number | null | undefined): string {
  if (watts === null || watts === undefined) return '–';
  return `${(watts / 1000).toFixed(1).replace('.', ',')} kW`;
}

export function kwh(wattHours: number | null | undefined): string {
  if (wattHours === null || wattHours === undefined) return '–';
  return `${(wattHours / 1000).toFixed(1).replace('.', ',')} kWh`;
}
