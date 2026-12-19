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
/** The Zaptec is charging: it says so, or the car draws real power */
export function isCharging(view: { connected: boolean; readings: { chargerMode: string | null; chargePowerW: number | null } | null }): boolean {
  if (!view.connected || !view.readings) return false;
  return view.readings.chargerMode === 'connected_charging' || (view.readings.chargePowerW ?? 0) > 100;
}

export function kw(watts: number | null | undefined): string {
  if (watts === null || watts === undefined) return '–';
  return `${(watts / 1000).toFixed(1).replace('.', ',')} kW`;
}

export function kwh(wattHours: number | null | undefined): string {
  if (wattHours === null || wattHours === undefined) return '–';
  return `${(wattHours / 1000).toFixed(1).replace('.', ',')} kWh`;
}

const DAY = new Intl.DateTimeFormat('nl-NL', { weekday: 'long', timeZone: 'Europe/Amsterdam' });

/** "piek 1,8 kW morgen 13:30" for the solar button; null without a forecast */
export function solarPeakText(peakW: number | null | undefined, at: string | null | undefined, now = new Date()): string | null {
  if (peakW === null || peakW === undefined || !at) return null;
  const when = new Date(at);
  const dayOf = (d: Date) => DAY.format(d);
  const tomorrow = new Date(now.getTime() + 86_400_000);
  const day = dayOf(when) === dayOf(now) ? 'vandaag' : dayOf(when) === dayOf(tomorrow) ? 'morgen' : dayOf(when);
  return `Piek ${kw(peakW)} ${day} ${TIME.format(when)}`;
}
