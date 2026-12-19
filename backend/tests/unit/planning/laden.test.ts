import { loadLadenSettings } from '../../../src/config/laden-settings';
import {
  availableForCar,
  energyNeededWh,
  nextReadyTime,
  pickCheapestSlots,
  solarCurrent,
  solarWorthIt,
  forecastPeak,
  estimatedSoc,
  expectedSolarWh,
  deadlineFor,
  deadlineText,
  directCostEur,
  energyForKnownPrices,
  priceNowEur,
  planningEnergyWh,
  targetReached
} from '../../../src/planning/laden';

const settings = loadLadenSettings({ HA_URL: 'http://ha:8123', HA_TOKEN: 't' }).laden!;
const twingo = settings.cars.find((c) => c.id === 'twingo')!;
const kia = settings.cars.find((c) => c.id === 'kia')!;
const setup = { phases: 3, voltage: 230, maxCurrentA: 13 };

describe('nextReadyTime', () => {
  it('is today when the time is still ahead, otherwise tomorrow (Dutch time)', () => {
    expect(nextReadyTime('06:00', new Date('2026-12-18T04:00:00Z')).toISOString()).toBe('2026-12-18T05:00:00.000Z');
    expect(nextReadyTime('06:00', new Date('2026-12-18T21:00:00Z')).toISOString()).toBe('2026-12-19T05:00:00.000Z');
  });
});

describe('energyNeededWh', () => {
  it('uses the state of charge for the Kia', () => {
    // 80% - 35% of 64.8 kWh / 0.9
    expect(energyNeededWh(kia, 80, 35, 0, 0.9)).toBe(32400);
  });
  it('assumes an empty battery for the Twingo, minus what this session delivered', () => {
    expect(energyNeededWh(twingo, 80, null, 4000, 0.9)).toBe(Math.round(22000 / 0.9 - 4000));
  });
  it('reports a reached target only for a car with a known state of charge', () => {
    expect(targetReached(kia, 80, 80)).toBe(true);
    expect(targetReached(kia, 80, 79)).toBe(false);
    expect(targetReached(twingo, 80, 100)).toBe(false);
  });
});

describe('pickCheapestSlots', () => {
  const start = Date.parse('2026-12-18T22:00:00Z');
  const prices = [5, 3, 9, 1, 3, 7].map((price, i) => ({
    start: new Date(start + i * 900_000).toISOString(),
    end: new Date(start + (i + 1) * 900_000).toISOString(),
    price
  }));

  it('takes the cheapest quarters until the energy is covered, in time order', () => {
    // 8970 W for a quarter = 2242 Wh; 4000 Wh needs two quarters: prices 1 and 3 (the earlier 3)
    const slots = pickCheapestSlots(prices, new Date(start), new Date(start + 6 * 900_000), 4000, 8970);
    expect(slots.map((s) => s.price)).toEqual([3, 1]);
  });
  it('ignores quarters after the deadline', () => {
    const slots = pickCheapestSlots(prices, new Date(start), new Date(start + 3 * 900_000), 4000, 8970);
    expect(slots.map((s) => s.price)).toEqual([5, 3]);
  });
  it('plans nothing when nothing is needed', () => {
    expect(pickCheapestSlots(prices, new Date(start), new Date(start + 6 * 900_000), 0, 8970)).toEqual([]);
  });
});

describe('solarCurrent', () => {
  it('pauses below the start threshold', () => {
    expect(solarCurrent(1400, 6, 1500, setup)).toBe(0);
  });
  it('charges at the car minimum between the threshold and the minimum power', () => {
    expect(solarCurrent(1500, 6, 1500, setup)).toBe(6);
    expect(solarCurrent(4000, 6, 1500, setup)).toBe(6);
    expect(solarCurrent(5000, 8, 1500, setup)).toBe(8);
  });
  it('only goes up once the surplus covers more than the minimum, capped at the maximum', () => {
    expect(solarCurrent(4830, 6, 1500, setup)).toBe(7);
    expect(solarCurrent(20000, 6, 1500, setup)).toBe(13);
  });
});

describe('availableForCar / solarWorthIt', () => {
  it('adds what the car draws to the meter surplus', () => {
    expect(availableForCar(1000, 0, 4140)).toBe(5140);
    expect(availableForCar(0, 500, 0)).toBe(-500);
    expect(availableForCar(null, null, 100)).toBeNull();
  });
  it('offers solar when a coming half hour reaches the minimum power, or when unknown', () => {
    expect(solarWorthIt(1440, 1500)).toBe(false);
    expect(solarWorthIt(1500, 1500)).toBe(true);
    expect(solarWorthIt(null, 1500)).toBe(true);
  });
  it('finds the highest coming half hour in the Solcast forecasts, skipping the past', () => {
    const today = [
      { period_start: '2026-12-19T10:00:00+01:00', pv_estimate: 2.4 },
      { period_start: '2026-12-19T13:00:00+01:00', pv_estimate: 0.4 }
    ];
    const tomorrow = [{ period_start: '2026-12-20T12:30:00+01:00', pv_estimate: 1.6 }];
    expect(forecastPeak([today, tomorrow], new Date('2026-12-19T12:00:00Z'))).toEqual({ w: 1600, at: '2026-12-20T11:30:00.000Z' });
    expect(forecastPeak([undefined, null], new Date())).toBeNull();
  });
});

describe('Twingo state of charge and the slower last part', () => {
  it('estimates from the entered value plus what was charged since', () => {
    // 50% entered at 1 kWh into the session; 5.4 kWh later 4.86 kWh is in a 22 kWh battery = +22.1%
    expect(estimatedSoc(twingo, { pct: 50, atWh: 1000 }, 6400, 0.9)).toBe(72.1);
    expect(estimatedSoc(twingo, null, 6400, 0.9)).toBeNull();
    // Kia: 41% reported at the start, 6.48 kWh * 0.9 later = +9% of 64.8 kWh
    expect(estimatedSoc(kia, { pct: 41, atWh: 0 }, 6480, 0.9)).toBe(50);
  });
  it('gives the part above 80% twice the time', () => {
    const needed = energyNeededWh(twingo, 100, 50, 0, 0.9);
    expect(needed).toBe(12222);
    // 80..100% = 4.4 kWh / 0.9 counted once more
    expect(planningEnergyWh(twingo, 100, needed, 0.9, 80, 2)).toBe(12222 + 4889);
    // starting above 80%: only the remaining part is slow
    expect(planningEnergyWh(twingo, 100, energyNeededWh(twingo, 100, 90, 0, 0.9), 0.9, 80, 2)).toBe(2 * 2444);
  });
  it('charges the Twingo at 8 A', () => {
    expect(twingo.maxCurrentA).toBe(8);
    expect(kia.maxCurrentA).toBe(13);
  });
});

describe('expectedSolarWh', () => {
  const opts = { factor: 0.8, baseLoadW: 400, startW: 1500, maxW: 9000 };
  it('counts usable half hours before the deadline only', () => {
    const periods = [
      { start: '2026-12-20T10:00:00Z', kw: 3 }, // 2.4 - 0.4 = 2 kW for 0.5 h = 1000 Wh
      { start: '2026-12-20T10:30:00Z', kw: 2 }, // 1.2 kW: below the start level
      { start: '2026-12-20T11:00:00Z', kw: 20 }, // capped at 9 kW, but only 15 minutes before the deadline
      { start: '2026-12-20T12:00:00Z', kw: 5 } // after the deadline
    ];
    expect(expectedSolarWh(periods, new Date('2026-12-20T09:00:00Z'), new Date('2026-12-20T11:15:00Z'), opts)).toBe(1000 + 2250);
  });
});

describe('priceNowEur', () => {
  it('finds the current quarter in euro', () => {
    const prices = [{ start: '2026-12-20T10:00:00Z', end: '2026-12-20T10:15:00Z', price: -150_000 }];
    expect(priceNowEur(prices, new Date('2026-12-20T10:05:00Z'))).toBe(-0.015);
    expect(priceNowEur(prices, new Date('2026-12-20T10:20:00Z'))).toBeNull();
  });
});

describe('later ready day', () => {
  const now = new Date('2026-12-19T20:00:00Z'); // Saturday 21:00
  it('uses the chosen day, or the next ready time once it has passed', () => {
    expect(deadlineFor('07:00', '2026-12-21', now).toISOString()).toBe('2026-12-21T06:00:00.000Z');
    expect(deadlineFor('06:00', '2026-12-18', now).toISOString()).toBe('2026-12-20T05:00:00.000Z');
    expect(deadlineText(new Date('2026-12-21T06:00:00Z'), now)).toBe('vóór ma 07:00');
    expect(deadlineText(new Date('2026-12-20T05:00:00Z'), now)).toBe('vóór 06:00');
  });
  it('plans only what the unknown later hours cannot carry', () => {
    const prices = [{ start: '2026-12-19T20:00:00Z', end: '2026-12-20T23:00:00Z', price: 1 }];
    // 10 hours after the known prices at 9 kW, counted half: 45 kWh
    expect(energyForKnownPrices(50_000, prices, now, new Date('2026-12-21T09:00:00Z'), 9000, 0.5)).toBe(5000);
    expect(energyForKnownPrices(20_000, prices, now, new Date('2026-12-21T09:00:00Z'), 9000, 0.5)).toBe(0);
    expect(energyForKnownPrices(20_000, prices, now, new Date('2026-12-20T09:00:00Z'), 9000, 0.5)).toBe(20_000);
  });
});

describe('directCostEur', () => {
  it('fills the quarters from the start at full power', () => {
    const prices = [
      { start: '2026-12-19T20:00:00Z', end: '2026-12-19T20:15:00Z', price: 3_000_000 }, // € 0,30
      { start: '2026-12-19T20:15:00Z', end: '2026-12-19T20:30:00Z', price: 1_000_000 } // € 0,10
    ];
    // 9 kW: 2.25 kWh per quarter; 3 kWh = 2.25 * 0.30 + 0.75 * 0.10
    expect(directCostEur(prices, new Date('2026-12-19T20:00:00Z'), 3000, 9000)).toBe(0.75);
    expect(directCostEur([], new Date(), 3000, 9000)).toBeNull();
  });
});

