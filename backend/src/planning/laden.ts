import { DateTime } from 'luxon';
import { CarConfig } from '../config/laden-settings';
import { ZONE } from './local-time';

/**
 * Pure decisions of the laadsturing: how much energy a car still needs, which quarters are the cheapest
 * before the ready time, and which current follows the solar surplus. No I/O here, so it is easy to test.
 */

/**
 * slim: solar during the day, the rest in the cheapest quarters before the ready time · zon: follow the solar surplus ·
 * goedkoop: cheapest quarters before the ready time · direct: full power now · uit: no charging
 */
export type LaadModus = 'slim' | 'zon' | 'goedkoop' | 'direct' | 'uit';

export const LAAD_MODI: LaadModus[] = ['slim', 'zon', 'goedkoop', 'direct', 'uit'];

export interface PriceSlot {
  /** ISO UTC */
  start: string;
  /** ISO UTC */
  end: string;
  /** Any unit; only the order matters for choosing */
  price: number;
}

export interface ElectricalSetup {
  phases: number;
  voltage: number;
  maxCurrentA: number;
}

/** Power at a current on every phase */
export function powerAt(currentA: number, setup: Pick<ElectricalSetup, 'phases' | 'voltage'>): number {
  return currentA * setup.phases * setup.voltage;
}

/** Next instant (after now) at which the Dutch wall clock shows readyTime "HH:mm" */
export function nextReadyTime(readyTime: string, now: Date): Date {
  const [hour, minute] = readyTime.split(':').map(Number);
  let candidate = DateTime.fromJSDate(now, { zone: ZONE }).set({ hour, minute, second: 0, millisecond: 0 });
  if (candidate.toMillis() <= now.getTime()) candidate = candidate.plus({ days: 1 }).set({ hour, minute });
  return candidate.toJSDate();
}

/**
 * Energy still to take from the wall. With a known state of charge: what is missing to the target.
 * Without one (Twingo): a full battery minus what this session already delivered, so the plan is
 * never too short; the car stops by itself when it is full.
 */
export function energyNeededWh(
  car: CarConfig,
  targetPct: number,
  socPct: number | null,
  sessionEnergyWh: number,
  efficiency: number
): number {
  const target = car.alwaysFull ? 100 : targetPct;
  if (socPct !== null) {
    return Math.max(0, Math.round(((target - socPct) / 100) * car.batteryWh / efficiency));
  }
  return Math.max(0, Math.round(((target / 100) * car.batteryWh) / efficiency - sessionEnergyWh));
}

/**
 * State of charge to plan with: the car's own sensor when it has one, otherwise what the household entered
 * (at a moment when the session had delivered atWh) plus what was charged since. null when unknown.
 */
export function estimatedSoc(car: CarConfig, input: { pct: number; atWh: number } | null, sessionEnergyWh: number, efficiency: number): number | null {
  if (!input) return null;
  const added = (Math.max(0, sessionEnergyWh - input.atWh) * efficiency) / car.batteryWh * 100;
  return Math.min(100, Math.round((input.pct + added) * 10) / 10);
}

/**
 * Energy to plan for at full power: the part above taperFromPct charges slower, so it counts taperFactor times.
 * neededWh is what still has to come from the wall to reach targetPct.
 */
export function planningEnergyWh(car: CarConfig, targetPct: number, neededWh: number, efficiency: number, taperFromPct: number, taperFactor: number): number {
  if (neededWh <= 0) return 0;
  const target = car.alwaysFull ? 100 : targetPct;
  const from = target - ((neededWh * efficiency) / car.batteryWh) * 100;
  const slowPct = Math.max(0, target - Math.max(from, taperFromPct));
  const slowWh = ((slowPct / 100) * car.batteryWh) / efficiency;
  return Math.round(neededWh + slowWh * (taperFactor - 1));
}

/** True once a car with a known state of charge has reached its target */
export function targetReached(car: CarConfig, targetPct: number, socPct: number | null): boolean {
  return !car.alwaysFull && socPct !== null && socPct >= targetPct;
}

/**
 * The cheapest quarters between now and the deadline that together deliver neededWh at powerW.
 * A quarter that has already started, or runs past the deadline, counts for the part that is left.
 * Equal prices: the earlier quarter wins. Returned in time order.
 */
export function pickCheapestSlots(prices: PriceSlot[], now: Date, deadline: Date, neededWh: number, powerW: number): PriceSlot[] {
  if (neededWh <= 0 || powerW <= 0) return [];
  const usable = prices
    .map((slot) => {
      const from = Math.max(Date.parse(slot.start), now.getTime());
      const to = Math.min(Date.parse(slot.end), deadline.getTime());
      return { slot, energyWh: to > from ? (powerW * (to - from)) / 3_600_000 : 0 };
    })
    .filter((s) => s.energyWh > 0)
    .sort((a, b) => a.slot.price - b.slot.price || Date.parse(a.slot.start) - Date.parse(b.slot.start));

  const chosen: PriceSlot[] = [];
  let planned = 0;
  for (const { slot, energyWh } of usable) {
    if (planned >= neededWh) break;
    chosen.push(slot);
    planned += energyWh;
  }
  return chosen.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
}

/** True when the instant falls inside one of the slots */
export function inSlots(slots: PriceSlot[], now: Date): boolean {
  const t = now.getTime();
  return slots.some((slot) => Date.parse(slot.start) <= t && t < Date.parse(slot.end));
}

/**
 * Current for the solar mode. availableW is the power the car may use: the surplus at the meter plus what the
 * car draws now. Enough for the car's minimum: follow it (up to the maximum). Less, but at least startW:
 * charge at the minimum and let the grid top up. Below that: pause (0).
 */
export function solarCurrent(availableW: number, minCurrentA: number, startW: number, setup: ElectricalSetup): number {
  const perAmp = setup.phases * setup.voltage;
  const affordable = Math.floor(availableW / perAmp);
  if (affordable >= minCurrentA) return Math.min(affordable, setup.maxCurrentA);
  return availableW >= startW ? minCurrentA : 0;
}

/** Surplus the car may use: what goes back to the grid, minus what is taken from it, plus what the car draws now */
export function availableForCar(gridExportW: number | null, gridImportW: number | null, chargePowerW: number | null): number | null {
  if (gridExportW === null && gridImportW === null) return null;
  return (gridExportW ?? 0) - (gridImportW ?? 0) + Math.max(0, chargePowerW ?? 0);
}

export interface Decision {
  /** Current per phase to allow; 0 pauses */
  currentA: number;
  /** Dutch explanation for the home screen */
  reason: string;
  /** Follows the solar surplus (changes are held for the update interval) */
  solar?: boolean;
  /** Solar surplus (W) the decision was based on */
  surplusW?: number;
}

/**
 * Solar energy the car can expect between now and the deadline, from Solcast half hours (kW):
 * the forecast times `factor`, minus the house's base load, counted only when that reaches startW and at most maxW.
 */
export function expectedSolarWh(
  periods: { start: string; kw: number }[],
  now: Date,
  deadline: Date,
  opts: { factor: number; baseLoadW: number; startW: number; maxW: number }
): number {
  let total = 0;
  for (const period of periods) {
    const start = Date.parse(period.start);
    const from = Math.max(start, now.getTime());
    const to = Math.min(start + 30 * 60_000, deadline.getTime());
    if (to <= from) continue;
    const surplusW = period.kw * 1000 * opts.factor - opts.baseLoadW;
    if (surplusW < opts.startW) continue;
    total += (Math.min(surplusW, opts.maxW) * (to - from)) / 3_600_000;
  }
  return Math.round(total);
}

/** Price of the quarter that holds now, in € per kWh (prices come in 1e-7 €), or null */
export function priceNowEur(prices: PriceSlot[] | null, now: Date): number | null {
  const slot = prices?.find((p) => Date.parse(p.start) <= now.getTime() && now.getTime() < Date.parse(p.end));
  return slot ? slot.price / 10_000_000 : null;
}

/**
 * Highest forecast solar power from now on, from Solcast's `detailedForecast` attribute
 * (30-minute periods with `pv_estimate` in kW). Periods that have already ended are skipped.
 */
export function forecastPeak(detailedForecasts: unknown[], now: Date): { w: number; at: string } | null {
  let best: { w: number; at: string } | null = null;
  for (const detailed of detailedForecasts) {
    if (!Array.isArray(detailed)) continue;
    for (const period of detailed) {
      const start = Date.parse(period?.period_start);
      const kw = Number(period?.pv_estimate);
      if (Number.isNaN(start) || !Number.isFinite(kw) || start + 30 * 60_000 <= now.getTime()) continue;
      const w = Math.round(kw * 1000);
      if (!best || w > best.w) best = { w, at: new Date(start).toISOString() };
    }
  }
  return best;
}

/** Solar mode only when some coming half hour is forecast to reach minW; an unknown forecast does not hide it */
export function solarWorthIt(peakW: number | null | undefined, minW: number): boolean {
  return typeof peakW !== 'number' || peakW >= minW;
}

/** The ready moment: readyTime on readyDate ("YYYY-MM-DD", Dutch calendar) when that is still ahead, else the next readyTime */
export function deadlineFor(readyTime: string, readyDate: string | null, now: Date): Date {
  if (readyDate) {
    const [hour, minute] = readyTime.split(':').map(Number);
    const at = DateTime.fromISO(readyDate, { zone: ZONE }).set({ hour, minute, second: 0, millisecond: 0 });
    if (at.isValid && at.toMillis() > now.getTime()) return at.toJSDate();
  }
  return nextReadyTime(readyTime, now);
}

/** "vóór 06:00" within a day, else "vóór ma 06:00" */
export function deadlineText(deadline: Date, now: Date): string {
  const at = DateTime.fromJSDate(deadline, { zone: ZONE });
  if (deadline.getTime() - now.getTime() <= 24 * 3_600_000) return `vóór ${at.toFormat('HH:mm')}`;
  return `vóór ${at.setLocale('nl').toFormat('ccc HH:mm').replace('.', '')}`;
}

/**
 * Energy to take from the known prices when the ready moment lies beyond them: the unknown hours later on can
 * still deliver part of it (counted at `unknownShare` of full power), so only the rest is planned now.
 */
export function energyForKnownPrices(planWh: number, prices: PriceSlot[], now: Date, deadline: Date, powerW: number, unknownShare: number): number {
  // Prices that never arrived do not count as time left: from now on the hours shrink towards the deadline
  const knownEnd = Math.max(now.getTime(), prices.reduce((latest, p) => Math.max(latest, Date.parse(p.end)), 0));
  if (knownEnd >= deadline.getTime()) return planWh;
  const unknownWh = (powerW * (deadline.getTime() - knownEnd)) / 3_600_000;
  return Math.max(0, Math.round(planWh - unknownWh * unknownShare));
}

/** What charging energyWh at powerW from `start` on would have cost (prices in 1e-7 € per kWh); null without prices */
export function directCostEur(prices: PriceSlot[], start: Date, energyWh: number, powerW: number): number | null {
  if (energyWh <= 0) return 0;
  const sorted = [...prices].sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  let left = energyWh;
  let cost = 0;
  let used = 0;
  for (const slot of sorted) {
    const from = Math.max(Date.parse(slot.start), start.getTime());
    const to = Date.parse(slot.end);
    if (to <= from) continue;
    const wh = Math.min(left, (powerW * (to - from)) / 3_600_000);
    cost += (wh / 1000) * (slot.price / 10_000_000);
    used += wh;
    left -= wh;
    if (left <= 0) break;
  }
  if (used === 0) return null;
  if (left > 0) cost += (left / used) * cost;
  return Math.round(cost * 100) / 100;
}

/**
 * What one kWh into the car costs right now, in €: the sun part at the feed-in price it would otherwise earn,
 * the rest from the grid at the quarter price.
 */
export function chargeCostNowEur(chargeW: number, surplusW: number, priceEur: number, tax: FeedInTax): number {
  if (chargeW <= 0) return priceEur;
  const solarW = Math.min(chargeW, Math.max(0, surplusW));
  return (solarW * feedInEur(priceEur, tax) + (chargeW - solarW) * priceEur) / chargeW;
}

export interface FeedInTax {
  /** Energy tax per kWh excluding VAT */
  energyTaxEur: number;
  /** 1.21 */
  vatFactor: number;
}

/** What a fed-back kWh earns: the purchase price without VAT and without energy tax (no VAT on feed-in) */
export function feedInEur(priceEur: number, tax: FeedInTax): number {
  return priceEur / tax.vatFactor - tax.energyTaxEur;
}

