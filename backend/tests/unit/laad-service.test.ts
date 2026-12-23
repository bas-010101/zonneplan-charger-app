import { FakeTable } from './fake-table';
import { loadLadenSettings } from '../../src/config/laden-settings';
import { LaadService } from '../../src/services/laad-service';
import { HomeAssistantClient } from '../../src/clients/home-assistant-client';

const HH = 'household';
/** last_changed per entity, for the plug sensor tests */
const lastChanged: Record<string, string> = {};

function setup(states: Record<string, string>, prices: any[] | null = [], attributes: Record<string, any> = {}, env: Record<string, string> = { AUTO_DETECT_CAR: 'false' }) {
  const settings = loadLadenSettings({ HA_URL: 'http://ha:8123', HA_TOKEN: 't', ...env }).laden!;
  const calls: { service: string; data: any }[] = [];
  const notes: string[] = [];
  const extras: any[] = [];
  const ha = {
    getState: jest.fn(async (id: string) => {
      if (id === settings.entities.chargerInfo) return { entity_id: id, state: 'on', attributes: { id: 'charger-1', installation_id: 'inst-1' } };
      return id in states ? { entity_id: id, state: states[id], attributes: attributes[id] ?? {}, last_changed: lastChanged[id] } : null;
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
    notify: async (_h, title, body, _ex, extra) => {
      notes.push(`${title}: ${body}`);
      extras.push(extra);
    }
  });
  return { settings, states, calls, notes, extras, service };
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

  it('puts choice buttons on the plug-in message and accepts them only with its token', async () => {
    const states = base('disconnected');
    const { notes, extras, calls, service } = setup(states, null);
    await service.choose(HH, { car: 'twingo', mode: 'goedkoop' });
    states['sensor.zaptec_lader_opladermodus'] = 'connected_requesting';
    await service.tick(HH);
    const extra = extras[notes.findIndex((n) => n.startsWith('Twingo aangesloten'))];
    expect(extra.actions.map((a: any) => a.action)).toEqual(['direct', 'slim', 'zon']); // no forecast read: the solar mode is not hidden
    await expect(service.chooseByAction(`${HH}.wrong`, 'direct')).rejects.toThrow(/verlopen/);
    await service.chooseByAction(extra.actionToken, 'direct');
    expect((await service.view(HH)).mode).toBe('direct');
    expect((await service.view(HH)).currentA).toBe(13);
    expect(calls.some((c) => c.service === 'zaptec.authorize_charging')).toBe(true);
    expect(notes.some((n) => n.startsWith('Laden aangepast'))).toBe(false);
  });

  it('says once that charging started, but not at night', async () => {
    const states = base('connected_requesting');
    const day = setup(states, null);
    await day.service.choose(HH, { car: 'twingo', mode: 'direct' }, new Date('2026-12-19T14:00:00Z'));
    states['sensor.zaptec_lader_opladermodus'] = 'connected_charging';
    states['sensor.zaptec_lader_laadvermogen'] = '5400';
    await day.service.tick(HH, new Date('2026-12-19T14:01:00Z'));
    await day.service.tick(HH, new Date('2026-12-19T14:02:00Z'));
    expect(day.notes.filter((n) => n.startsWith('Twingo laadt'))).toEqual([expect.stringMatching(/Laden gestart met 5,4 kW/)]);

    const nightStates = base('connected_requesting');
    const night = setup(nightStates, null);
    await night.service.choose(HH, { car: 'twingo', mode: 'direct' }, new Date('2026-12-19T22:30:00Z'));
    nightStates['sensor.zaptec_lader_opladermodus'] = 'connected_charging';
    await night.service.tick(HH, new Date('2026-12-19T22:31:00Z'));
    expect(night.notes.some((n) => n.startsWith('Twingo laadt'))).toBe(false);
  });

  it('says the Twingo is full when the car stops by itself', async () => {
    const states = { ...base('connected_charging'), 'sensor.zaptec_lader_laadvermogen': '5400' };
    const { notes, service } = setup(states, null);
    await service.choose(HH, { car: 'twingo', mode: 'direct' }, new Date('2026-12-19T14:00:00Z'));
    states['sensor.zaptec_lader_opladermodus'] = 'connected_finished';
    states['sensor.zaptec_lader_laadvermogen'] = '0';
    states['sensor.zaptec_lader_totale_laadsessie'] = '12.3';
    await service.tick(HH, new Date('2026-12-19T15:00:00Z'));
    await service.tick(HH, new Date('2026-12-19T15:01:00Z'));
    expect(notes.filter((n) => n.startsWith('Twingo is klaar'))).toEqual(['Twingo is klaar: Laden gestopt. De auto is vol. 12,3 kWh geladen.']);
  });

  it('does not call a car that was already full at plug-in full again', async () => {
    const { notes, service } = setup(base('connected_finished'), null);
    await service.choose(HH, { car: 'twingo', mode: 'goedkoop' });
    await service.tick(HH);
    expect(notes.some((n) => n.includes('is klaar'))).toBe(false);
  });

  it('presses resume when Direct is chosen while the charger says finished, once', async () => {
    const { calls, service } = setup(base('connected_finished'), null);
    await service.tick(HH, new Date('2026-12-19T16:59:00Z'));
    await service.choose(HH, { car: 'twingo', mode: 'direct' }, new Date('2026-12-19T17:00:00Z'));
    await service.tick(HH, new Date('2026-12-19T17:20:00Z'));
    expect(calls.filter((c) => c.service === 'button.press')).toEqual([
      { service: 'button.press', data: { entity_id: 'button.zaptec_lader_hervat_het_opladen' } }
    ]);
  });

  it('resumes a finished charger after the app paused it for a cheap quarter', async () => {
    const start = Date.parse('2026-12-18T22:00:00Z');
    const prices = [9, 1].map((price, i) => ({
      start: new Date(start + i * 900_000).toISOString(),
      end: new Date(start + (i + 1) * 900_000).toISOString(),
      price
    }));
    const states = base('connected_requesting');
    const { calls, service } = setup(states, prices);
    await service.choose(HH, { car: 'kia', mode: 'goedkoop', kiaTargetPct: 37 }, new Date(start));
    states['sensor.zaptec_lader_opladermodus'] = 'connected_finished';
    await service.tick(HH, new Date(start + 900_000 + 60_000));
    expect(calls.some((c) => c.service === 'button.press')).toBe(true);
  });

  it('reads the charge power in the unit the sensor reports', async () => {
    const states = { ...base('connected_charging'), 'sensor.zaptec_lader_laadvermogen': '5.4' };
    const { service } = setup(states, null, { 'sensor.zaptec_lader_laadvermogen': { unit_of_measurement: 'kW' } });
    await service.choose(HH, { car: 'twingo', mode: 'direct' });
    expect((await service.view(HH)).readings?.chargePowerW).toBe(5400);
  });

  it('stops charging when Uit is chosen', async () => {
    const { calls, service } = setup({ ...base('connected_charging'), 'sensor.zaptec_lader_laadvermogen': '5400' }, null);
    await service.choose(HH, { car: 'twingo', mode: 'direct' });
    await service.choose(HH, { mode: 'uit' });
    expect(calls.at(-1)).toEqual({ service: 'zaptec.limit_current', data: { installation_id: 'inst-1', available_current: 0 } });
    expect(calls.some((c) => c.service === 'button.press')).toBe(false);
  });

  it('charges Direct with the chosen current, never below the car minimum', async () => {
    const { calls, service } = setup(base('connected_charging'), null);
    await service.choose(HH, { car: 'kia', mode: 'direct', kiaTargetPct: 80 });
    await service.choose(HH, { directCurrentA: 7 });
    expect(calls.at(-1)?.data.available_current).toBe(7);
    expect((await service.view(HH)).reason).toBe('Laadt direct met 7 A (4,8 kW).');
    await expect(service.choose(HH, { directCurrentA: 5 })).rejects.toThrow(/tussen 6 en 13 A/);
    await service.choose(HH, { car: 'twingo' });
    expect((await service.view(HH)).directCurrentA).toBe(13);
    await expect(service.choose(HH, { directCurrentA: 7 })).rejects.toThrow(/tussen 8 en 13 A/);
  });

  it('puts the Direct current back to full on a new plug-in or another mode', async () => {
    const states = base('connected_charging');
    const { service } = setup(states, null);
    await service.choose(HH, { car: 'kia', mode: 'direct', kiaTargetPct: 80 });
    await service.choose(HH, { directCurrentA: 7 });
    await service.choose(HH, { mode: 'goedkoop' });
    await service.choose(HH, { mode: 'direct' });
    expect((await service.view(HH)).directCurrentA).toBe(13);
    await service.choose(HH, { directCurrentA: 7 });
    states['sensor.zaptec_lader_opladermodus'] = 'disconnected';
    await service.tick(HH);
    states['sensor.zaptec_lader_opladermodus'] = 'connected_charging';
    await service.tick(HH);
    expect((await service.view(HH)).directCurrentA).toBe(13);
  });

  it('adds the charged energy to the last Kia report and starts again from a new one', async () => {
    const states = { ...base('connected_charging'), 'sensor.niro_ev_battery_level': '41' };
    const { service } = setup(states, null);
    await service.choose(HH, { car: 'kia', mode: 'direct', kiaTargetPct: 80 });
    expect((await service.view(HH)).socPct).toBe(41);
    expect((await service.view(HH)).socEstimated).toBe(false);
    states['sensor.zaptec_lader_totale_laadsessie'] = '6.48';
    await service.tick(HH);
    let view = await service.view(HH);
    expect(view.socPct).toBe(50);
    expect(view.socEstimated).toBe(true);
    // The car reports 52% at 6.48 kWh; 3.24 kWh later that is 52 + 4.5
    states['sensor.niro_ev_battery_level'] = '52';
    await service.tick(HH);
    states['sensor.zaptec_lader_totale_laadsessie'] = '9.72';
    await service.tick(HH);
    view = await service.view(HH);
    expect(view.socPct).toBe(56.5);
  });

  it('stops the Kia on the estimate before the car reports the target', async () => {
    const states = { ...base('connected_charging'), 'sensor.niro_ev_battery_level': '75' };
    const { calls, service } = setup(states, null);
    await service.choose(HH, { car: 'kia', mode: 'direct', kiaTargetPct: 80 });
    expect(calls.at(-1)?.data.available_current).toBe(13);
    states['sensor.zaptec_lader_totale_laadsessie'] = '3.7';
    await service.tick(HH);
    expect(calls.at(-1)?.data.available_current).toBe(0);
    expect((await service.view(HH)).reason).toMatch(/is op ≈ 80%/);
  });

  it('slim: counts on the forecast sun and plans only the rest from the grid', async () => {
    // Kia 70% -> 80% = 7.2 kWh from the wall. Tomorrow 10:00-14:00 UTC 5 kW: 4 h * 3.6 kW = 14.4 kWh, but the ready time is 13:00 local
    const forecast = {
      detailedForecast: Array.from({ length: 8 }, (_, i) => ({ period_start: new Date(Date.parse('2026-12-20T09:00:00Z') + i * 1_800_000).toISOString(), pv_estimate: 5 }))
    };
    const now = new Date('2026-12-19T22:00:00Z');
    const prices = Array.from({ length: 16 }, (_, i) => ({
      start: new Date(now.getTime() + i * 900_000).toISOString(),
      end: new Date(now.getTime() + (i + 1) * 900_000).toISOString(),
      price: i === 0 ? 1 : 9
    }));
    const states = { ...base('connected_requesting'), 'sensor.niro_ev_battery_level': '70' };
    const { calls, service } = setup(states, prices, { 'sensor.solcast_pv_forecast_voorspelling_morgen': forecast });
    await service.tick(HH, now);
    await service.choose(HH, { car: 'kia', mode: 'slim', kiaTargetPct: 80, readyTime: '13:00' }, now);
    const view = await service.view(HH, now);
    expect(view.expectedSolarKwh).toBe(10.8);
    expect(view.plannedSlots).toEqual([]);
    expect(calls.at(-1)?.data.available_current ?? 0).toBe(0);
    expect(view.reason).toMatch(/Slim: 10,8 kWh zon verwacht vóór 13:00/);

    // Kia target 100%: 30% = 21.6 kWh needed, the sun gives 10.8, the rest from the cheap first quarter onwards
    await service.choose(HH, { kiaTargetPct: 100 }, now);
    expect(calls.some((c) => c.service === 'zaptec.limit_current' && c.data.available_current === 13)).toBe(true);
    expect((await service.view(HH, now)).reason).toMatch(/^Slim: laadt nu/);
  });

  it('always charges at full power below the price limit, also past the Kia target', async () => {
    const now = new Date('2026-12-20T12:00:00Z');
    const prices = [{ start: '2026-12-20T12:00:00Z', end: '2026-12-20T12:15:00Z', price: -200_000 }];
    const states = { ...base('connected_charging'), 'sensor.niro_ev_battery_level': '85' };
    const { calls, service } = setup(states, prices);
    await service.choose(HH, { car: 'kia', mode: 'goedkoop', kiaTargetPct: 80 }, now);
    expect(calls.at(-1)?.data.available_current).toBe(0);
    await service.choose(HH, { cheapBelowEur: 0.05 }, now);
    expect(calls.at(-1)?.data.available_current).toBe(13);
    expect((await service.view(HH, now)).reason).toBe('Stroom kost nu -2 ct per kWh, onder je grens van 5 ct: laadt op vol vermogen.');
    await expect(service.choose(HH, { cheapBelowEur: 3 })).rejects.toThrow(/tussen -1 en 1/);
  });

  it('counts the cost of a plug-in, the free sun part, and keeps it after unplugging', async () => {
    const start = new Date('2026-12-19T20:00:00Z');
    const prices = Array.from({ length: 8 }, (_, i) => ({
      start: new Date(start.getTime() + i * 900_000).toISOString(),
      end: new Date(start.getTime() + (i + 1) * 900_000).toISOString(),
      price: 2_000_000
    }));
    const states = { ...base('connected_charging'), 'sensor.zaptec_lader_laadvermogen': '9000', 'sensor.electricity_meter_energieverbruik': '9' };
    const { service } = setup(states, prices);
    await service.choose(HH, { car: 'twingo', mode: 'direct' }, start);
    states['sensor.zaptec_lader_totale_laadsessie'] = '2';
    await service.tick(HH, new Date(start.getTime() + 15 * 60_000));
    // Half of it on the sun: the car draws 9 kW, only 4.5 kW comes from the grid
    states['sensor.electricity_meter_energieverbruik'] = '4.5';
    states['sensor.zaptec_lader_totale_laadsessie'] = '4';
    await service.tick(HH, new Date(start.getTime() + 30 * 60_000));
    const view = await service.view(HH, new Date(start.getTime() + 30 * 60_000));
    expect(view.sessionCost).toEqual({ kwh: 4, solarKwh: 1, costEur: 0.67, directCostEur: 0.8, savedEur: 0.13 });
    states['sensor.zaptec_lader_opladermodus'] = 'disconnected';
    await service.tick(HH, new Date(start.getTime() + 31 * 60_000));
    const after = await service.view(HH);
    expect(after.sessionCost).toBeNull();
    expect(after.history).toEqual([expect.objectContaining({ car: 'twingo', kwh: 4, solarKwh: 1, costEur: 0.67, directCostEur: 0.8 })]);
    expect(after.totals).toEqual({ since: start.toISOString(), sessions: 1, kwh: 4, solarKwh: 1, costEur: 0.67, savedEur: 0.13 });
  });

  it('waits for later prices when the car is needed in a few days', async () => {
    const now = new Date('2026-12-19T20:00:00Z');
    const prices = [{ start: '2026-12-19T20:00:00Z', end: '2026-12-20T23:00:00Z', price: 1 }];
    const states = { ...base('connected_requesting'), 'sensor.niro_ev_battery_level': '70' };
    const { calls, service } = setup(states, prices);
    await service.choose(HH, { car: 'kia', mode: 'goedkoop', kiaTargetPct: 80, readyDate: '2026-12-22' }, now);
    expect(calls.at(-1)?.data.available_current).toBe(0);
    expect((await service.view(HH, now)).reason).toMatch(/Wacht op de prijzen .* vóór di 06:00/);
    await expect(service.choose(HH, { readyDate: '2027-01-30' }, now)).rejects.toThrow(/komende week/);
  });

  it('slim: skips weak sun when a kWh now costs more than in the cheap night quarters', async () => {
    const now = new Date('2026-12-20T13:00:00Z');
    // Day 20 ct now (sun fed back earns 7,4 ct), night 15 ct
    const prices = Array.from({ length: 64 }, (_, i) => ({
      start: new Date(now.getTime() + i * 900_000).toISOString(),
      end: new Date(now.getTime() + (i + 1) * 900_000).toISOString(),
      price: i < 32 ? 2_000_000 : 1_500_000
    }));
    // 1.6 kW going back: the Kia's minimum 6 A (4.1 kW) needs 2.5 kW from the grid
    const states = { ...base('connected_requesting'), 'sensor.niro_ev_battery_level': '70', 'sensor.electricity_meter_energieverbruik': '0', 'sensor.electricity_meter_energieproductie': '1.6' };
    const { calls, service } = setup(states, prices);
    await service.tick(HH, now);
    await service.choose(HH, { car: 'kia', mode: 'slim', kiaTargetPct: 80 }, now);
    expect(calls.at(-1)?.data.available_current ?? 0).toBe(0);
    expect((await service.view(HH, now)).reason).toMatch(/te weinig zon. Een kWh kost nu 15,1 ct, in de goedkoopste kwartieren vóór 06:00 15 ct/);

    // Plenty of sun: all sun at 9 ct beats the night
    states['sensor.electricity_meter_energieproductie'] = '6';
    await service.tick(HH, new Date(now.getTime() + 20 * 60_000));
    expect((await service.view(HH)).currentA).toBe(8);
  });

  describe('recognises the car', () => {
    const PLUG = 'binary_sensor.niro_ev_battery_plug';
    const auto = { AUTO_DETECT_CAR: 'true' };

    it('takes the Kia when its cable sensor turns on, and says so in the plug-in message', async () => {
      const states = { ...base('disconnected'), [PLUG]: 'off' };
      const { notes, service } = setup(states, null, {}, auto);
      const t0 = new Date('2026-12-23T16:00:00Z');
      await service.tick(HH, t0);
      states['sensor.zaptec_lader_opladermodus'] = 'connected_requesting';
      await service.tick(HH, new Date(t0.getTime() + 60_000));
      expect(notes).toEqual([]); // waits for the car to report
      states[PLUG] = 'on';
      lastChanged[PLUG] = new Date(t0.getTime() + 90_000).toISOString();
      await service.tick(HH, new Date(t0.getTime() + 120_000));
      expect((await service.view(HH)).car).toBe('kia');
      expect(notes[0]).toMatch(/^Kia Niro aangesloten \(herkend\)/);
    });

    it('takes the Twingo when no Kia cable shows up, and corrects to the Kia on a late report', async () => {
      const states = { ...base('disconnected'), [PLUG]: 'on' };
      lastChanged[PLUG] = '2026-12-22T08:00:00Z';
      const { notes, service } = setup(states, null, {}, auto);
      const t0 = new Date('2026-12-23T16:00:00Z');
      // The Kia was at the charger before and left; an old "on" from yesterday does not count, its "off" does
      states['sensor.zaptec_lader_opladermodus'] = 'connected_requesting';
      await service.tick(HH, new Date(t0.getTime() - 3_600_000));
      states['sensor.zaptec_lader_opladermodus'] = 'disconnected';
      await service.tick(HH, new Date(t0.getTime() - 60_000));
      states['sensor.zaptec_lader_opladermodus'] = 'connected_requesting';
      await service.tick(HH, t0);
      await service.tick(HH, new Date(t0.getTime() + 3 * 60_000));
      // Still the old "on": not enough to call it the Twingo
      expect((await service.view(HH)).carDetected).toBe(false);
      states[PLUG] = 'off';
      lastChanged[PLUG] = new Date(t0.getTime() + 3 * 60_000).toISOString();
      await service.tick(HH, new Date(t0.getTime() + 4 * 60_000));
      expect((await service.view(HH)).car).toBe('twingo');
      expect(notes.at(-1)).toMatch(/^Het is de Twingo: Geen andere auto meldt een laadkabel/);

      states[PLUG] = 'on';
      lastChanged[PLUG] = new Date(t0.getTime() + 10 * 60_000).toISOString();
      await service.tick(HH, new Date(t0.getTime() + 11 * 60_000));
      expect((await service.view(HH)).car).toBe('kia');
      expect(notes.at(-1)).toMatch(/^Het is de Kia Niro: Home Assistant meldt/);
    });

    it('keeps the car the household picked', async () => {
      const states = { ...base('connected_requesting'), [PLUG]: 'off' };
      const { service } = setup(states, null, {}, auto);
      const t0 = new Date('2026-12-23T16:00:00Z');
      await service.tick(HH, t0);
      await service.choose(HH, { car: 'kia' }, new Date(t0.getTime() + 60_000));
      await service.tick(HH, new Date(t0.getTime() + 5 * 60_000));
      expect((await service.view(HH)).car).toBe('kia');
    });
  
    it('does not take the Kia when it is plugged in somewhere else', async () => {
      const states = { ...base('disconnected'), [PLUG]: 'off', 'device_tracker.niro_location': 'not_home', 'zone.home': 'zoning' };
      const { service } = setup(states, null, { 'device_tracker.niro_location': { latitude: 52.1, longitude: 5.1 }, 'zone.home': { latitude: 52.0, longitude: 5.0 } }, auto);
      const t0 = new Date('2026-12-23T16:00:00Z');
      await service.tick(HH, t0);
      states['sensor.zaptec_lader_opladermodus'] = 'connected_requesting';
      states[PLUG] = 'on';
      lastChanged[PLUG] = new Date(t0.getTime() + 30_000).toISOString();
      await service.tick(HH, new Date(t0.getTime() + 60_000));
      await service.tick(HH, new Date(t0.getTime() + 3 * 60_000));
      expect((await service.view(HH)).car).toBe('twingo');
    });
  
    it('leaves the car as it was when the Kia sensor says nothing, even when its zone says not_home', async () => {
      const states = { ...base('disconnected'), [PLUG]: 'unknown', 'device_tracker.niro_location': 'not_home', 'zone.home': 'zoning' };
      const { notes, service } = setup(states, null, { 'device_tracker.niro_location': { latitude: 52.0003, longitude: 5.0002 }, 'zone.home': { latitude: 52.0, longitude: 5.0 } }, auto);
      const t0 = new Date('2026-12-23T16:00:00Z');
      await service.choose(HH, { car: 'kia' }, t0);
      states['sensor.zaptec_lader_opladermodus'] = 'connected_requesting';
      await service.tick(HH, new Date(t0.getTime() + 60_000));
      await service.tick(HH, new Date(t0.getTime() + 3 * 60_000));
      const view = await service.view(HH);
      expect(view.car).toBe('kia');
      expect(view.carDetected).toBe(false);
      expect(notes.at(-1)).toMatch(/^Kia Niro aangesloten:/);
    });
  
    it('takes the Kia when it reports charging while the cable sensor says nothing', async () => {
      const states = { ...base('disconnected'), [PLUG]: 'unknown', 'binary_sensor.niro_ev_battery_charge': 'off' };
      const { service } = setup(states, null, {}, auto);
      const t0 = new Date('2026-12-23T16:00:00Z');
      await service.tick(HH, t0);
      states['sensor.zaptec_lader_opladermodus'] = 'connected_charging';
      states['binary_sensor.niro_ev_battery_charge'] = 'on';
      lastChanged['binary_sensor.niro_ev_battery_charge'] = new Date(t0.getTime() + 30_000).toISOString();
      await service.tick(HH, new Date(t0.getTime() + 60_000));
      expect((await service.view(HH)).car).toBe('kia');
    });
  });
});
