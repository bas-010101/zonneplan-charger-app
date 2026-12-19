import { ChargePlanService, NotifyEffect } from '../../src/services/charge-plan-service';
import { ZonneplanLinkService } from '../../src/services/zonneplan-link-service';
import { WeeklyScheduleService } from '../../src/services/weekly-schedule-service';
import { PlugSessionStore } from '../../src/services/plug-session-store';
import { ZonneplanClient, ZonneplanError } from '../../src/clients/zonneplan-client';
import { ZonneplanLink, toLinkRow } from '../../src/models/zonneplan-link';
import { resolveLocal } from '../../src/planning/local-time';
import { PlannerAdjustment } from '../../src/planning/planner';
import { FakeTable } from './fake-table';

const HH = 'hash-abc';

function link(overrides: Partial<ZonneplanLink> = {}): ZonneplanLink {
  return {
    status: 'linked',
    email: 'a@b.nl',
    accessToken: 'at',
    accessTokenExpiresAt: '2099-01-01T00:00:00.000Z',
    refreshToken: 'rt',
    chargePoints: [{ connectionUuid: 'conn-1', chargePointUuid: 'cp-1', label: 'Laadpaal' }],
    vehicles: [{ vehicleUuid: 'veh-1', label: 'Auto' }],
    connectionUuid: 'conn-1',
    priceConnectionUuid: 'conn-1',
    chargePointUuid: 'cp-1',
    vehicleUuid: 'veh-1',
    linkedAt: '2026-10-01T00:00:00.000Z',
    linkedByDevice: 'dev-1',
    expiredNotifiedAt: null,
    ...overrides
  };
}

async function setup(options: { linked?: ZonneplanLink | null; failWith?: Error; settleMs?: number } = {}) {
  const table = new FakeTable();
  const reading = { current: { energyDeliveredWh: 0, vehicles: [{ vehicleUuid: 'veh-1', label: 'Auto', batteryCapacityWh: 10000 }] } };
  if (options.linked !== null) table.set('HouseholdSchedules', toLinkRow(HH, options.linked ?? link()));

  const client = {
    setChargePlan: jest.fn(async () => {
      if (options.failWith) throw options.failWith;
    }),
    // A fresh reading before a plan is sent on a household action (spec 009 research §5)
    getChargePoint: jest.fn(async () => reading.current),
    removeChargePlan: jest.fn(async () => undefined)
  };
  const notified: NotifyEffect[] = [];
  // In-memory adjustments; adoption replaces the manual moment like AdjustmentService does
  const adjustments: PlannerAdjustment[] = [];
  const adoptFromZonneplan = jest.fn(async (_hh: string, localDateTime: string) => {
    const kept = adjustments.filter((a) => a.kind !== 'one-off');
    adjustments.splice(0, adjustments.length, ...kept, { id: 'zp-1', kind: 'one-off', localDateTime, origin: 'zonneplan' });
  });
  const weeklyScheduleService = new WeeklyScheduleService(table.asClient());
  await weeklyScheduleService.update(HH, 'dev-1', [{ day: 'Wednesday', time: '09:00' }], true);

  const service = new ChargePlanService({
    zonneplanClient: client as unknown as ZonneplanClient,
    zonneplanLinkService: new ZonneplanLinkService(table.asClient(), client as unknown as ZonneplanClient),
    weeklyScheduleService,
    plugSessionStore: new PlugSessionStore(table.asClient()),
    loadAdjustments: async () => adjustments,
    adoptFromZonneplan,
    notify: async (_hh, effect) => {
      notified.push(effect);
    },
    settleMs: options.settleMs
  });
  return { table, client, notified, service, adjustments, adoptFromZonneplan, weeklyScheduleService, reading };
}

const plugIn = { type: 'observed' as const, carState: 'connected' as const, rawState: 'VehicleDetected', activePlanEnd: null, energyDeliveredWh: 0, capacityWh: 10000 };

describe('ChargePlanService.replan', () => {
  it('on plug-in sets the plan at Zonneplan with Dutch end time and vehicle, saves and notifies', async () => {
    const { table, client, notified, service } = await setup();
    const session = await service.replan(HH, plugIn, resolveLocal('2026-10-26T20:00'));

    expect(client.setChargePlan).toHaveBeenCalledWith('at', { connectionUuid: 'conn-1', chargePointUuid: 'cp-1' }, '2026-10-28 09:00:00', 'veh-1', 100);
    expect(session).toMatchObject({ connected: true, planStatus: 'applied', appliedTarget: '2026-10-28T09:00' });
    expect(table.get('ChargerStatus', HH, 'plug-session')).toMatchObject({ planStatus: 'applied', appliedTarget: '2026-10-28T09:00' });
    expect(notified.map((n) => n.kind)).toEqual(['plan_set']);
  });

  it('records a Zonneplan failure and notifies plan_failed', async () => {
    const { notified, service } = await setup({ failWith: new ZonneplanError('ZONNEPLAN_UNAVAILABLE', 'down') });
    const session = await service.replan(HH, plugIn, resolveLocal('2026-10-26T20:00'));

    expect(session).toMatchObject({ planStatus: 'failed', attemptCount: 1 });
    expect(session.lastError).toContain('ZONNEPLAN_UNAVAILABLE');
    expect(notified.map((n) => n.kind)).toEqual(['plan_failed']);
  });

  it('does not call Zonneplan when not linked; reports no target', async () => {
    const { client, notified, service } = await setup({ linked: null });
    await service.replan(HH, plugIn, resolveLocal('2026-10-26T20:00'));

    expect(client.setChargePlan).not.toHaveBeenCalled();
    expect(notified.map((n) => n.kind)).toEqual(['no_target']);
  });

  it('ignores in-app changes while the Zonneplan link is expired (no failing remove, no push)', async () => {
    const { table, client, notified, service } = await setup();
    await service.replan(HH, plugIn, resolveLocal('2026-10-26T20:00'));
    table.set('HouseholdSchedules', toLinkRow(HH, link({ status: 'expired' })));
    notified.length = 0;

    await service.replan(HH, { type: 'householdChanged', byDeviceName: 'Mama' }, resolveLocal('2026-10-26T20:30'));
    expect(client.removeChargePlan).not.toHaveBeenCalled();
    expect(notified).toEqual([]);
    expect(table.get('ChargerStatus', HH, 'plug-session')).toMatchObject({ planStatus: 'applied' });
  });

  it('keeps going when a notification fails', async () => {
    const { service, table } = await setup();
    (service as any).deps.notify = async () => {
      throw new Error('fcm down');
    };
    await service.replan(HH, plugIn, resolveLocal('2026-10-26T20:00'));
    expect(table.get('ChargerStatus', HH, 'plug-session')).toMatchObject({ planStatus: 'applied' });
  });
});

describe('ChargePlanService.planView', () => {
  it('shows the target and the occurrences; Zonneplan reporting our own end time is not a change', async () => {
    const { service } = await setup();
    await service.replan(HH, plugIn, resolveLocal('2026-10-26T20:00'));
    await service.replan(HH, { ...plugIn, activePlanEnd: '2026-10-28T09:00' }, resolveLocal('2026-10-26T20:05'));

    const view = await service.planView(HH, resolveLocal('2026-10-26T20:10'));
    expect(view).toMatchObject({
      target: { localDateTime: '2026-10-28T09:00', source: 'schedule' },
      appliedTarget: '2026-10-28T09:00',
      carConnected: true,
      planStatus: 'applied',
      changedInZonneplanApp: false,
      linkStatus: 'linked'
    });
    expect(view.occurrences[0]).toMatchObject({ localDateTime: '2026-10-28T09:00', isTarget: true, skipped: false, overridden: false });
  });

  it('a change in the Zonneplan app is adopted: target and applied plan follow it (spec 003 FR-018)', async () => {
    const { client, service } = await setup();
    await service.replan(HH, plugIn, resolveLocal('2026-10-26T20:00'));
    await service.replan(HH, { ...plugIn, activePlanEnd: '2026-10-28T12:00' }, resolveLocal('2026-10-26T20:05'));

    const view = await service.planView(HH, resolveLocal('2026-10-26T20:10'));
    expect(view).toMatchObject({
      target: { localDateTime: '2026-10-28T12:00', source: 'one-off', origin: 'zonneplan' },
      appliedTarget: '2026-10-28T12:00',
      planStatus: 'applied'
    });
    expect(client.setChargePlan).toHaveBeenCalledTimes(1); // only our own plug-in plan, never the adopted one
  });

  it('reports not_linked and no target without a link', async () => {
    const { service } = await setup({ linked: null });
    const view = await service.planView(HH, resolveLocal('2026-10-26T20:10'));
    expect(view).toMatchObject({ target: null, linkStatus: 'not_linked', carConnected: null });
  });
});

describe('ChargePlanService.replan: plans made in the Zonneplan app (spec 003 US3)', () => {
  const standby = (activePlanEnd: string | null) => ({ type: 'observed' as const, carState: 'disconnected' as const, rawState: 'Standby', activePlanEnd });

  it('adopts a new end time seen at Zonneplan: stores it, notifies, never calls Zonneplan', async () => {
    const { client, notified, service, adoptFromZonneplan } = await setup();
    const now = resolveLocal('2026-10-26T20:00');
    const session = await service.replan(HH, standby('2026-10-30T08:00'), now);

    expect(adoptFromZonneplan).toHaveBeenCalledWith(HH, '2026-10-30T08:00', now);
    expect(client.setChargePlan).not.toHaveBeenCalled();
    expect(notified.map((n) => [n.kind, n.target?.localDateTime])).toEqual([['plan_adopted', '2026-10-30T08:00']]);
    expect(session).toMatchObject({ lastSentPlanEnd: '2026-10-30T08:00', zonneplanPlanEnd: '2026-10-30T08:00' });

    // The same observation on the next poll adopts nothing
    await service.replan(HH, standby('2026-10-30T08:00'), resolveLocal('2026-10-26T20:05'));
    expect(adoptFromZonneplan).toHaveBeenCalledTimes(1);
    expect(notified).toHaveLength(1);
  });

  it('plugging in with the adopted plan still at Zonneplan sends nothing (FR-019)', async () => {
    const { client, service } = await setup();
    await service.replan(HH, standby('2026-10-30T08:00'), resolveLocal('2026-10-26T20:00'));
    const session = await service.replan(HH, { ...plugIn, activePlanEnd: '2026-10-30T08:00' }, resolveLocal('2026-10-26T21:00'));

    expect(client.setChargePlan).not.toHaveBeenCalled();
    expect(session).toMatchObject({ connected: true, planStatus: 'applied', appliedTarget: '2026-10-30T08:00' });
  });

  it('reapply sets the current target again', async () => {
    const { client, service } = await setup();
    await service.replan(HH, plugIn, resolveLocal('2026-10-26T20:00'));
    await service.replan(HH, { ...plugIn, activePlanEnd: '2026-10-28T09:00' }, resolveLocal('2026-10-26T20:05'));
    const cleared = await service.replan(HH, { ...plugIn, activePlanEnd: null }, resolveLocal('2026-10-26T20:10'));
    expect(cleared.planStatus).toBe('cleared');

    await service.replan(HH, { type: 'reapply', byDeviceName: 'Papa' }, resolveLocal('2026-10-26T20:15'));
    expect(client.setChargePlan).toHaveBeenCalledTimes(2);
  });

  it('planView labels an adopted manual moment with its origin', async () => {
    const { service } = await setup();
    await service.replan(HH, standby('2026-10-30T08:00'), resolveLocal('2026-10-26T20:00'));
    const view = await service.planView(HH, resolveLocal('2026-10-26T20:05'));
    expect(view.target).toMatchObject({ localDateTime: '2026-10-30T08:00', source: 'one-off', origin: 'zonneplan', adjustmentId: 'zp-1' });
    expect(view.occurrences.find((o) => o.localDateTime === '2026-10-28T09:00')).toMatchObject({ overridden: true });
  });
});


describe('ChargePlanService.setAmount (spec 009 US1)', () => {
  const PLUG_IN_AT = resolveLocal('2026-10-26T20:00');
  const SETTLE = 2000;

  beforeEach(() => jest.useFakeTimers({ now: PLUG_IN_AT, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }));
  afterEach(() => jest.useRealTimers());

  /** Plugged in on full, plan applied; returns the session start the home screen would send back */
  async function pluggedIn(options: Parameters<typeof setup>[0] = {}, addedWh = 0) {
    const ctx = await setup({ settleMs: SETTLE, ...options });
    const session = await ctx.service.replan(HH, { ...plugIn, energyDeliveredWh: addedWh }, PLUG_IN_AT);
    ctx.client.setChargePlan.mockClear();
    ctx.notified.length = 0;
    return { ...ctx, sessionStartedAt: session.sessionStartedAt! };
  }

  const sentPercentages = (client: { setChargePlan: jest.Mock }) => client.setChargePlan.mock.calls.map((c: any[]) => c[4]);

  it('stores the choice at once and shows it, before anything is sent', async () => {
    const { client, service, sessionStartedAt } = await pluggedIn();
    await service.setAmount(HH, { amount: 6000, sessionStartedAt, byDeviceId: 'dev-2', byDeviceName: 'Papa' });

    expect(client.setChargePlan).not.toHaveBeenCalled();
    const view = await service.planView(HH);
    expect(view).toMatchObject({ charge: { amount: 6000, origin: 'app', capacityWh: 10000, addedWh: 0 }, sessionStartedAt });
  });

  it('quick changes send one plan with the last value, and one notification, after the pause (SC-006)', async () => {
    const { client, notified, service, sessionStartedAt } = await pluggedIn();
    for (const amount of [8000, 6500, 4000, 2300, 4100, 6000]) {
      await service.setAmount(HH, { amount, sessionStartedAt, byDeviceId: 'dev-2', byDeviceName: 'Papa' });
      await jest.advanceTimersByTimeAsync(300);
    }
    expect(client.setChargePlan).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(SETTLE);
    await service.idle(HH);
    expect(sentPercentages(client)).toEqual([60]);
    expect(notified).toEqual([expect.objectContaining({ kind: 'plan_changed', amount: 6000, byDeviceName: 'Papa' })]);
  });

  it('a value set back to what Zonneplan has before the pause ends sends nothing', async () => {
    const { client, service, sessionStartedAt } = await pluggedIn();
    await service.setAmount(HH, { amount: 6000, sessionStartedAt });
    await service.setAmount(HH, { amount: 'full', sessionStartedAt });
    await jest.advanceTimersByTimeAsync(SETTLE);
    await service.idle(HH);
    expect(client.setChargePlan).not.toHaveBeenCalled();
  });

  it('a choice made while a replan waits for Zonneplan is not lost (spec 006 research §3)', async () => {
    const { client, service, sessionStartedAt } = await pluggedIn();
    let release!: () => void;
    client.setChargePlan.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));

    await service.setAmount(HH, { amount: 6000, sessionStartedAt });
    await jest.advanceTimersByTimeAsync(SETTLE); // the replan for 6 kWh is now waiting for Zonneplan
    const second = service.setAmount(HH, { amount: 2000, sessionStartedAt });
    release();
    await second;
    await jest.advanceTimersByTimeAsync(SETTLE);
    await service.idle(HH);

    expect(sentPercentages(client)).toEqual([60, 20]);
    expect((await service.planView(HH)).charge?.amount).toBe(2000);
  });

  it.each([-2000, 12000])('rejects %p: not on the scale', async (amount) => {
    const { service, sessionStartedAt } = await pluggedIn();
    await expect(service.setAmount(HH, { amount, sessionStartedAt })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect((await service.planView(HH)).charge?.amount).toBe('full');
  });

  it('accepts any amount on the scale', async () => {
    const { service, sessionStartedAt } = await pluggedIn();
    await expect(service.setAmount(HH, { amount: 7300, sessionStartedAt })).resolves.toMatchObject({ chargeAmount: 7300 });
  });

  it('accepts exactly what has been added: charge nothing more', async () => {
    const { service, sessionStartedAt } = await pluggedIn({}, 6300);
    await expect(service.setAmount(HH, { amount: 6300, sessionStartedAt })).resolves.toMatchObject({ chargeAmount: 6300 });
  });

  it('turns a choice below what has been added into "nothing more", instead of refusing a screen that is a poll behind', async () => {
    const { service, sessionStartedAt } = await pluggedIn({}, 4800);
    await expect(service.setAmount(HH, { amount: 4000, sessionStartedAt })).resolves.toMatchObject({ chargeAmount: 4800 });
    await expect(service.setAmount(HH, { amount: 0, sessionStartedAt })).resolves.toMatchObject({ chargeAmount: 4800 });
  });

  it('refuses a choice when the capacity is unknown', async () => {
    const ctx = await setup({ settleMs: SETTLE });
    const session = await ctx.service.replan(HH, { ...plugIn, capacityWh: null }, PLUG_IN_AT);
    await expect(ctx.service.setAmount(HH, { amount: 'full', sessionStartedAt: session.sessionStartedAt! })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'De accu van de auto is niet bekend bij Zonneplan.'
    });
    expect((await ctx.service.planView(HH)).charge).toBeNull();
  });

  it('0 removes the plan from Zonneplan after the pause, and a stop above 0 sets it again', async () => {
    const { client, notified, service, sessionStartedAt } = await pluggedIn();
    await service.setAmount(HH, { amount: 0, sessionStartedAt, byDeviceId: 'dev-2', byDeviceName: 'Papa' });
    await jest.advanceTimersByTimeAsync(SETTLE);
    await service.idle(HH);
    expect(client.removeChargePlan).toHaveBeenCalledTimes(1);
    expect(notified).toEqual([expect.objectContaining({ kind: 'plan_removed', amount: 0, byDeviceName: 'Papa' })]);
    expect(await service.planView(HH)).toMatchObject({ charge: { amount: 0 }, planStatus: 'none' });

    await service.setAmount(HH, { amount: 6000, sessionStartedAt });
    await jest.advanceTimersByTimeAsync(SETTLE);
    await service.idle(HH);
    expect(sentPercentages(client)).toEqual([60]);
    expect(await service.planView(HH)).toMatchObject({ charge: { amount: 6000 }, planStatus: 'applied' });
  });

  it('rejects a choice for a session that has ended or been replaced', async () => {
    const { service, sessionStartedAt } = await pluggedIn();
    await expect(service.setAmount(HH, { amount: 6000, sessionStartedAt: '2026-10-26T18:00:00.000Z' })).rejects.toMatchObject({ code: 'CONFLICT' });

    await service.replan(HH, { type: 'observed', carState: 'disconnected', rawState: 'Standby', activePlanEnd: null }, resolveLocal('2026-10-26T21:00'));
    await expect(service.setAmount(HH, { amount: 6000, sessionStartedAt })).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('rejects a choice while automatic planning is off or Zonneplan is not linked', async () => {
    const off = await pluggedIn();
    await off.weeklyScheduleService.update(HH, 'dev-1', [{ day: 'Wednesday', time: '09:00' }], false);
    await expect(off.service.setAmount(HH, { amount: 6000, sessionStartedAt: off.sessionStartedAt })).rejects.toMatchObject({ code: 'CONFLICT' });

    const expired = await pluggedIn();
    expired.table.set('HouseholdSchedules', toLinkRow(HH, link({ status: 'expired' })));
    await expect(expired.service.setAmount(HH, { amount: 6000, sessionStartedAt: expired.sessionStartedAt })).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('planView has no charge and no session while the car is not connected', async () => {
    const { service } = await setup({ settleMs: SETTLE });
    expect(await service.planView(HH)).toMatchObject({ charge: null, sessionStartedAt: null });
  });

  it('sliding back to what was added removes our plan, without a notification', async () => {
    const { client, notified, service, sessionStartedAt, reading } = await pluggedIn({}, 6300);
    reading.current.energyDeliveredWh = 6300;
    await service.setAmount(HH, { amount: 6300, sessionStartedAt, byDeviceId: 'dev-2', byDeviceName: 'Papa' });
    await jest.advanceTimersByTimeAsync(SETTLE);
    await service.idle(HH);

    expect(client.setChargePlan).not.toHaveBeenCalled();
    expect(client.removeChargePlan).toHaveBeenCalledTimes(1);
    expect(notified).toEqual([]);
    expect(await service.planView(HH)).toMatchObject({ charge: { amount: 6300, addedWh: 6300 }, planStatus: 'none' });
  });

  it('after a slider change Zonneplan is asked only for what is missing (FR-011)', async () => {
    const { client, service, sessionStartedAt } = await pluggedIn({}, 3000);
    await service.setAmount(HH, { amount: 8000, sessionStartedAt });
    await jest.advanceTimersByTimeAsync(SETTLE);
    await service.idle(HH);
    expect(sentPercentages(client)).toEqual([50]);
  });
});

describe('ChargePlanService.replan: an amount changed in the Zonneplan app (spec 009)', () => {
  const AT = resolveLocal('2026-10-26T20:00');
  const poll = (activePlanEnd: string | null, activePlanPercentage: number | null, energyDeliveredWh = 0) => ({
    type: 'observed' as const,
    carState: 'connected' as const,
    rawState: 'VehicleDetected',
    activePlanEnd,
    activePlanPercentage,
    energyDeliveredWh
  });

  async function connectedOnFull() {
    const ctx = await setup({ settleMs: 10 });
    await ctx.service.replan(HH, plugIn, AT);
    await ctx.service.replan(HH, poll('2026-10-28T09:00', 100), resolveLocal('2026-10-26T20:05'));
    ctx.client.setChargePlan.mockClear();
    ctx.notified.length = 0;
    return ctx;
  }

  it('adopts 8 kWh without calling Zonneplan and tells the household once', async () => {
    const { client, notified, service } = await connectedOnFull();
    const session = await service.replan(HH, poll('2026-10-28T09:00', 80), resolveLocal('2026-10-26T20:10'));

    expect(client.setChargePlan).not.toHaveBeenCalled();
    expect(session).toMatchObject({ chargeAmount: 8000, appliedAmount: 8000, amountOrigin: 'zonneplan' });
    expect(notified.map((n) => n.kind)).toEqual(['plan_adopted']);
    expect(await service.planView(HH, resolveLocal('2026-10-26T20:10'))).toMatchObject({ charge: { amount: 8000, origin: 'zonneplan' } });
  });

  it('end time and amount changed in one poll: both adopted, one notification', async () => {
    const { client, notified, service, adoptFromZonneplan } = await connectedOnFull();
    const session = await service.replan(HH, poll('2026-10-29T07:00', 80), resolveLocal('2026-10-26T20:10'));

    expect(adoptFromZonneplan).toHaveBeenCalledTimes(1);
    expect(client.setChargePlan).not.toHaveBeenCalled();
    expect(session).toMatchObject({ appliedTarget: '2026-10-29T07:00', chargeAmount: 8000, amountOrigin: 'zonneplan' });
    expect(notified.map((n) => n.kind)).toEqual(['plan_adopted']);
  });

  it('moving the slider afterwards replaces the adopted amount', async () => {
    const { client, service } = await connectedOnFull();
    const session = await service.replan(HH, poll('2026-10-28T09:00', 80), resolveLocal('2026-10-26T20:10'));

    await service.setAmount(HH, { amount: 6000, sessionStartedAt: session.sessionStartedAt! }, resolveLocal('2026-10-26T20:11'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    await service.idle(HH);
    expect(client.setChargePlan.mock.calls.map((c: any[]) => c[4])).toEqual([60]);
  });
});

describe('ChargePlanService: only what is missing is asked (spec 009 US2)', () => {
  const AT = resolveLocal('2026-10-26T20:00');
  const SETTLE = 2000;
  const END = '2026-10-28T09:00';
  const poll = (activePlanEnd: string | null, activePlanPercentage: number | null, energyDeliveredWh: number) => ({
    type: 'observed' as const,
    carState: 'connected' as const,
    rawState: 'Charging',
    activePlanEnd,
    activePlanPercentage,
    energyDeliveredWh,
    capacityWh: 10000
  });

  beforeEach(() => jest.useFakeTimers({ now: AT, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }));
  afterEach(() => jest.useRealTimers());

  async function pluggedIn(capacityWh = 10000) {
    const ctx = await setup({ settleMs: SETTLE });
    const session = await ctx.service.replan(HH, { ...plugIn, capacityWh }, AT);
    ctx.reading.current.vehicles[0].batteryCapacityWh = capacityWh;
    ctx.client.setChargePlan.mockClear();
    ctx.client.getChargePoint.mockClear();
    ctx.notified.length = 0;
    return { ...ctx, sessionStartedAt: session.sessionStartedAt! };
  }

  /** Move the slider and wait for the plan to go out */
  async function choose(ctx: Awaited<ReturnType<typeof pluggedIn>>, amount: number | 'full') {
    await ctx.service.setAmount(HH, { amount, sessionStartedAt: ctx.sessionStartedAt, byDeviceId: 'dev-2', byDeviceName: 'Papa' });
    await jest.advanceTimersByTimeAsync(SETTLE);
    await ctx.service.idle(HH);
  }

  const lastSent = (client: { setChargePlan: jest.Mock }) => client.setChargePlan.mock.calls.at(-1)?.[4];

  it('a household action reads the charge point first and asks for the remainder from that reading (FR-013)', async () => {
    const ctx = await pluggedIn();
    ctx.reading.current.energyDeliveredWh = 3000;
    await choose(ctx, 8000);

    expect(ctx.client.getChargePoint).toHaveBeenCalledTimes(1);
    expect(lastSent(ctx.client)).toBe(50);
    expect(await ctx.service.planView(HH)).toMatchObject({ charge: { addedWh: 3000 } });
  });

  it('a failed reading uses the last known amount and still sends', async () => {
    const ctx = await pluggedIn();
    await ctx.service.replan(HH, poll(END, 100, 1000), resolveLocal('2026-10-26T20:05'));
    ctx.client.getChargePoint.mockRejectedValueOnce(new Error('down'));
    await choose(ctx, 8000);
    expect(lastSent(ctx.client)).toBe(70);
  });

  it('a poll uses its own reading, without an extra call', async () => {
    const ctx = await setup();
    await ctx.service.replan(HH, { ...plugIn, energyDeliveredWh: 2000 }, AT);
    expect(ctx.client.getChargePoint).not.toHaveBeenCalled();
    expect(lastSent(ctx.client)).toBe(80);
  });

  it('after Zonneplan removed a finished plan, sliding up asks only for the difference (scenario 1, FR-015)', async () => {
    const ctx = await pluggedIn();
    await choose(ctx, 4000);
    expect(lastSent(ctx.client)).toBe(40);

    await ctx.service.replan(HH, poll(END, 40, 4000), resolveLocal('2026-10-26T22:00'));
    const cleared = await ctx.service.replan(HH, poll(null, null, 4000), resolveLocal('2026-10-28T09:05'));
    expect(cleared.planStatus).toBe('cleared');

    ctx.reading.current.energyDeliveredWh = 4000;
    await choose(ctx, 6000);
    expect(lastSent(ctx.client)).toBe(20);
  });

  it('full after 8 kWh asks for what is missing, not for the whole battery (scenario 4, FR-012)', async () => {
    const ctx = await pluggedIn(11500);
    await choose(ctx, 8000);
    ctx.reading.current.energyDeliveredWh = 8000;
    await choose(ctx, 'full');
    expect(lastSent(ctx.client)).toBe(30.5);
  });

  it('a target change at 3 kWh with 8 kWh chosen asks for 5 kWh (scenario 2)', async () => {
    const ctx = await pluggedIn();
    await choose(ctx, 8000);
    ctx.reading.current.energyDeliveredWh = 3000;
    ctx.adjustments.push({ id: 'one-off-1', kind: 'one-off', localDateTime: '2026-10-27T18:00' });
    await ctx.service.replan(HH, { type: 'householdChanged', byDeviceName: 'Mama' }, resolveLocal('2026-10-26T21:00'));
    expect(lastSent(ctx.client)).toBe(50);
  });

  it('a retry is based on the amount at that time (scenario 3)', async () => {
    const ctx = await setup({ settleMs: SETTLE });
    ctx.client.setChargePlan.mockRejectedValueOnce(new ZonneplanError('ZONNEPLAN_UNAVAILABLE', 'down'));
    const failed = await ctx.service.replan(HH, plugIn, AT);
    expect(failed.planStatus).toBe('failed');

    await ctx.service.replan(HH, poll(null, null, 2000), resolveLocal('2026-10-26T20:05'));
    expect(lastSent(ctx.client)).toBe(80);
  });

  it('the chosen amount reached by the fresh reading removes our plan without a notification (FR-014)', async () => {
    const ctx = await pluggedIn();
    await choose(ctx, 4000);
    ctx.notified.length = 0;
    ctx.client.setChargePlan.mockClear();

    ctx.reading.current.energyDeliveredWh = 4000;
    const session = await ctx.service.replan(HH, { type: 'reapply', byDeviceName: 'Papa' }, resolveLocal('2026-10-26T22:00'));

    expect(ctx.client.setChargePlan).not.toHaveBeenCalled();
    expect(ctx.client.removeChargePlan).toHaveBeenCalledTimes(1);
    expect(ctx.notified).toEqual([]);
    expect(session).toMatchObject({ planStatus: 'none', appliedTarget: null, chargeAmount: 4000 });
  });

  it('with nothing left and no plan of ours, nothing is removed', async () => {
    const ctx = await setup({ settleMs: SETTLE });
    ctx.client.setChargePlan.mockRejectedValueOnce(new ZonneplanError('ZONNEPLAN_UNAVAILABLE', 'down'));
    await ctx.service.replan(HH, { ...plugIn, energyDeliveredWh: 9950 }, AT); // under 1% of the battery left: nothing to send
    expect(ctx.client.setChargePlan).not.toHaveBeenCalled();
    expect(ctx.client.removeChargePlan).not.toHaveBeenCalled();
  });

  it('a failed removal is retried by the next poll', async () => {
    const ctx = await pluggedIn();
    await choose(ctx, 4000);
    ctx.reading.current.energyDeliveredWh = 4000;
    ctx.client.removeChargePlan.mockRejectedValueOnce(new ZonneplanError('ZONNEPLAN_UNAVAILABLE', 'down'));

    const failed = await ctx.service.replan(HH, { type: 'reapply' }, resolveLocal('2026-10-26T22:00'));
    expect(failed.planStatus).toBe('failed');

    const retried = await ctx.service.replan(HH, poll(END, 40, 4000), resolveLocal('2026-10-26T22:05'));
    expect(ctx.client.removeChargePlan).toHaveBeenCalledTimes(2);
    expect(retried).toMatchObject({ planStatus: 'none', appliedTarget: null });
  });

  it('the notification states the chosen amount and not the remainder (FR-021)', async () => {
    const ctx = await pluggedIn();
    ctx.reading.current.energyDeliveredWh = 3000;
    await choose(ctx, 8000);
    expect(lastSent(ctx.client)).toBe(50);
    expect(ctx.notified).toEqual([expect.objectContaining({ kind: 'plan_changed', amount: 8000 })]);
  });

  it('the log states the chosen amount, the added amount and what was asked (FR-022)', async () => {
    const ctx = await pluggedIn();
    const log = jest.fn();
    (ctx.service as any).deps.log = log;
    ctx.reading.current.energyDeliveredWh = 3000;
    await choose(ctx, 8000);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/amount=8000\(app\) added=3000 effects=setPlan:2026-10-28T09:00@50%/));
  });

  it('polls after a plan for the remainder neither send nor adopt it (FR-016)', async () => {
    const ctx = await pluggedIn();
    ctx.reading.current.energyDeliveredWh = 3000;
    await choose(ctx, 8000);
    ctx.client.setChargePlan.mockClear();
    ctx.notified.length = 0;

    const first = await ctx.service.replan(HH, poll(END, 50, 3300), resolveLocal('2026-10-26T20:30'));
    const second = await ctx.service.replan(HH, poll(END, 50, 3600), resolveLocal('2026-10-26T20:35'));
    expect(ctx.client.setChargePlan).not.toHaveBeenCalled();
    expect(ctx.notified).toEqual([]);
    expect(first).toMatchObject({ chargeAmount: 8000, amountOrigin: 'app' });
    expect(second).toMatchObject({ chargeAmount: 8000, amountOrigin: 'app', addedWh: 3600 });
  });
});

describe('ChargePlanService: when things go differently (spec 009 US3)', () => {
  const AT = resolveLocal('2026-10-26T20:00');
  const END = '2026-10-28T09:00';
  const poll = (activePlanPercentage: number | null, energyDeliveredWh: number, capacityWh: number | null = 10000) => ({
    type: 'observed' as const,
    carState: 'connected' as const,
    rawState: 'Charging',
    activePlanEnd: END,
    activePlanPercentage,
    energyDeliveredWh,
    capacityWh
  });

  async function chargingOnFull() {
    const ctx = await setup({ settleMs: 10 });
    await ctx.service.replan(HH, plugIn, AT);
    await ctx.service.replan(HH, poll(100, 0), resolveLocal('2026-10-26T20:05'));
    ctx.client.setChargePlan.mockClear();
    ctx.notified.length = 0;
    return ctx;
  }

  it('a plan changed in the Zonneplan app during charging is counted on top of what was added, and left alone (FR-018)', async () => {
    const ctx = await chargingOnFull();
    const session = await ctx.service.replan(HH, poll(40, 3000), resolveLocal('2026-10-26T21:00'));
    expect(session).toMatchObject({ chargeAmount: 7000, amountOrigin: 'zonneplan', addedWh: 3000 });
    expect(ctx.client.setChargePlan).not.toHaveBeenCalled();

    await ctx.service.replan(HH, poll(40, 3500), resolveLocal('2026-10-26T21:05'));
    expect(ctx.client.setChargePlan).not.toHaveBeenCalled();
    expect((await ctx.service.planView(HH)).charge).toMatchObject({ amount: 7000, origin: 'zonneplan' });
  });

  it('100% adopted with something added becomes full', async () => {
    const ctx = await setup({ settleMs: 10 });
    await ctx.service.replan(HH, plugIn, AT);
    await ctx.service.replan(HH, poll(100, 0), resolveLocal('2026-10-26T20:05'));
    const chosen = await ctx.service.replan(HH, poll(50, 2000), resolveLocal('2026-10-26T20:10'));
    expect(chosen.chargeAmount).toBe(7000);

    const session = await ctx.service.replan(HH, poll(100, 2000), resolveLocal('2026-10-26T20:15'));
    expect(session).toMatchObject({ chargeAmount: 'full', amountOrigin: 'zonneplan' });
  });

  it('a capacity change with the same energy adopts nothing and keeps the amount', async () => {
    const ctx = await chargingOnFull();
    const session = await ctx.service.replan(HH, poll(50, 0, 20000), resolveLocal('2026-10-26T21:00'));
    expect(session).toMatchObject({ chargeAmount: 'full', amountOrigin: 'default', capacityWh: 20000 });
    expect(ctx.notified).toEqual([]);
  });

  it('with an unknown capacity the plan asks 100% and there is no charge view', async () => {
    const ctx = await setup({ settleMs: 10 });
    await ctx.service.replan(HH, { ...plugIn, capacityWh: null, energyDeliveredWh: 3000 }, AT);
    expect((ctx.client.setChargePlan.mock.calls as any[][])[0][4]).toBe(100);
    expect((await ctx.service.planView(HH)).charge).toBeNull();
  });

  it('nothing is adopted while the capacity is unknown', async () => {
    const ctx = await setup({ settleMs: 10 });
    await ctx.service.replan(HH, { ...plugIn, capacityWh: null }, AT);
    const session = await ctx.service.replan(HH, poll(50, 1000, null), resolveLocal('2026-10-26T20:30'));
    expect(session).toMatchObject({ chargeAmount: 'full', amountOrigin: 'default' });
  });
});
