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

/** "€ 1,23" */
export function euro(value: number): string {
  return `€ ${value.toFixed(2).replace('.', ',')}`;
}

/** Days to choose as ready day: today and the coming 7, as "YYYY-MM-DD" with a Dutch label */
export function readyDays(now: Date): { value: string; label: string }[] {
  const fmt = new Intl.DateTimeFormat('nl-NL', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Europe/Amsterdam' });
  const iso = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'Europe/Amsterdam' });
  return Array.from({ length: 8 }, (_, i) => {
    const day = new Date(now.getTime() + i * 86_400_000);
    return { value: iso.format(day), label: i === 0 ? 'vandaag' : i === 1 ? 'morgen' : fmt.format(day) };
  });
}

/** Savings over plug-ins that ended within `days` */
export function historyTotals(history: { end: string; kwh: number; solarKwh: number; costEur: number; directCostEur: number | null }[], now: Date, days: number) {
  const since = now.getTime() - days * 86_400_000;
  const recent = history.filter((h) => Date.parse(h.end) >= since);
  const sum = (f: (h: (typeof recent)[number]) => number) => Math.round(recent.reduce((t, h) => t + f(h), 0) * 100) / 100;
  return {
    count: recent.length,
    kwh: Math.round(recent.reduce((t, h) => t + h.kwh, 0) * 10) / 10,
    solarKwh: Math.round(recent.reduce((t, h) => t + h.solarKwh, 0) * 10) / 10,
    costEur: sum((h) => h.costEur),
    savedEur: sum((h) => (h.directCostEur === null ? 0 : h.directCostEur - h.costEur))
  };
}

