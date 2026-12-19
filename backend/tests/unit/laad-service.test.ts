import { FakeTable } from './fake-table';
import { loadLadenSettings } from '../../src/config/laden-settings';
import { LaadService } from '../../src/services/laad-service';
import { HomeAssistantClient } from '../../src/clients/home-assistant-client';

const HH = 'household';

function setup(states: Record<string, string>, prices: any[] | null = [], attributes: Record<string, any> = {}) {
  const settings = loadLadenSettings({ HA_URL: 'http://ha:8123', HA_TOKEN: 't' }).laden!;
  const calls: { service: string; data: any }[] = [];
  const notes: string[] = [];
  const ha = {
    getState: jest.fn(async (id: string) => {
      if (id === settings.entities.chargerInfo) return { entity_id: id, state: 'on', attributes: { id: 'charger-1', installation_id: 'inst-1' } };
      return id in states ? { entity_id: id, state: states[id], attributes: attributes[id] ?? {} } : null;
    }),
    callService: jest.fn(async (domain: string, service: string, data: any) => {
      calls.push({ service: `${domain}.${service}`, data });
    })
  } as unknown as HomeAssistantClient;
  const service = new LaadService({
    settings,
    ha,
    store: new FakeTable().asClient(),
    getPrices: async () => prices,
    notify: async (_h, title, body) => {
      notes.push(`${title}: ${body}`);
    }
  });
  return { settings, states, calls, notes, service };
}

const base = (mode: string) => ({
  'sensor.zaptec_lader_opladermodus': mode,
  'sensor.zaptec_lader_laadvermogen': '0',
  'sensor.zaptec_lader_totale_laadsessie': '0',
  'sensor.electricity_meter_energieverbruik': '0.3',
  'sensor.electricity_meter_energieproductie': '0',
  'sensor.niro_ev_battery_level': '35',
  'sensor.solcast_pv_forecast_voorspelling_vandaag': '2',
  'sensor.solcast_pv_forecast_voorspelling_morgen': '3'
});

describe('LaadService', () => {
  it('waits for the cheapest quarter after plug-in and charges inside it', async () => {
    const start = Date.parse('2026-12-18T22:00:00Z');
    const prices = [9, 1].map((price, i) => ({
      start: new Date(start + i * 900_000).toISOString(),
      end: new Date(start + (i + 1) * 900_000).toISOString(),
      price
    }));
    const { calls, notes, service } = setup(base('connected_requesting'), prices);
    await service.choose(HH, { car: 'kia', mode: 'goedkoop', kiaTargetPct: 37 }, new Date(start));
    // 2% of 64.8 kWh fits in one quarter: the cheap second one
    expect(calls.at(-1)).toEqual({ service: 'zaptec.limit_current', data: { installation_id: 'inst-1', available_current: 0 } });
    expect(notes[0]).toMatch(/Kia Niro aangesloten/);

    await service.tick(HH, new Date(start + 900_000 + 60_000));
    expect(calls.some((c) => c.service === 'zaptec.limit_current' && c.data.available_current === 13)).toBe(true);
    expect(calls.some((c) => c.service === 'zaptec.authorize_charging')).toBe(true);
  });

  it('stops the Kia at its target', async () => {
    const { calls, service } = setup({ ...base('connected_charging'), 'sensor.niro_ev_battery_level': '80' });
    await service.choose(HH, { car: 'kia', mode: 'direct', kiaTargetPct: 80 });
    expect(calls.at(-1)?.data.available_current).toBe(0);
    expect((await service.view(HH)).done).toBe(true);
  });

  it('charges the minimum on a little sun and holds changes for the update interval', async () => {
    const states = { ...base('connected_charging'), 'sensor.electricity_meter_energieverbruik': '0', 'sensor.electricity_meter_energieproductie': '2' };
    const { calls, service } = setup(states);
    const t0 = new Date('2026-12-19T11:00:00Z');
    await service.choose(HH, { car: 'kia', mode: 'zon', kiaTargetPct: 80 }, t0);
    expect(calls.at(-1)?.data.available_current).toBe(6);

    // Much more sun a minute later: no change before 15 minutes have passed
    states['sensor.electricity_meter_energieproductie'] = '9';
    states['sensor.zaptec_lader_laadvermogen'] = '4140';
    const before = calls.length;
    await service.tick(HH, new Date(t0.getTime() + 60_000));
    expect(calls.length).toBe(before);
    await service.tick(HH, new Date(t0.getTime() + 16 * 60_000));
    expect(calls.at(-1)?.data.available_current).toBe(13);
  });

  it('refuses the solar mode when too little sun is forecast', async () => {
    const weak = { detailedForecast: [{ period_start: '2026-12-20T12:30:00+01:00', pv_estimate: 1.2 }] };
    const { service } = setup(base('disconnected'), [], { 'sensor.solcast_pv_forecast_voorspelling_morgen': weak });
    await service.tick(HH, new Date('2026-12-19T13:00:00Z'));
    await expect(service.choose(HH, { mode: 'zon' })).rejects.toThrow(/nergens 1,5 kW zon/);
    expect((await service.view(HH)).solarAvailable).toBe(false);
  });

  it('gives the charger full current back after unplugging', async () => {
    const states = base('connected_requesting');
    const { calls, service } = setup(states, null);
    await service.choose(HH, { car: 'twingo', mode: 'zon' });
    states['sensor.zaptec_lader_opladermodus'] = 'disconnected';
    await service.tick(HH);
    expect(calls.at(-1)?.data.available_current).toBe(13);
    expect((await service.view(HH)).connected).toBe(false);
  });

  it('shows the coming 24 hours of prices in € per kWh and the Solcast half hours', async () => {
    const now = new Date('2026-12-19T12:00:00Z');
    const prices = [
      { start: '2026-12-19T11:00:00Z', end: '2026-12-19T11:15:00Z', price: 2_000_000 },
      { start: '2026-12-19T12:00:00Z', end: '2026-12-19T12:15:00Z', price: 2_607_041 },
      { start: '2026-12-20T13:00:00Z', end: '2026-12-20T13:15:00Z', price: 1 }
    ];
    const forecast = { detailedForecast: [{ period_start: '2026-12-19T13:30:00+01:00', pv_estimate: 0.4 }] };
    const { service } = setup(base('disconnected'), prices, { 'sensor.solcast_pv_forecast_voorspelling_vandaag': forecast });
    await service.tick(HH, now);
    const view = await service.view(HH, now);
    expect(view.prices).toEqual([{ start: '2026-12-19T12:00:00Z', end: '2026-12-19T12:15:00Z', eurPerKwh: 0.2607 }]);
    expect(view.solarForecast).toEqual([{ start: '2026-12-19T12:30:00.000Z', kw: 0.4 }]);
  });
});
