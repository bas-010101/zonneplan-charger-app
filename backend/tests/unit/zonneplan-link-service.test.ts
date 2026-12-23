import { ZonneplanLinkService, LinkError } from '../../src/services/zonneplan-link-service';
import { ZonneplanClient, ZonneplanError } from '../../src/clients/zonneplan-client';
import { ZonneplanLink, toLinkRow } from '../../src/models/zonneplan-link';
import { emptyPlugSession } from '../../src/models/plug-session';
import { FakeTable } from './fake-table';

const HH = 'hash-abc';
const NOW = new Date('2026-10-26T12:00:00Z');

function baseLink(overrides: Partial<ZonneplanLink> = {}): ZonneplanLink {
  return {
    status: 'linked',
    email: 'a@b.nl',
    accessToken: 'at-1',
    accessTokenExpiresAt: new Date(NOW.getTime() + 60 * 60 * 1000).toISOString(),
    refreshToken: 'rt-1',
    chargePoints: [{ connectionUuid: 'conn-1', chargePointUuid: 'cp-1', label: 'Laadpaal' }],
    vehicles: [],
    connectionUuid: 'conn-1',
    priceConnectionUuid: 'conn-1',
    chargePointUuid: 'cp-1',
    vehicleUuid: null,
    linkedAt: NOW.toISOString(),
    linkedByDevice: 'dev-1',
    expiredNotifiedAt: null,
    ...overrides
  };
}

function setup(link: ZonneplanLink | null, client: Partial<Record<keyof ZonneplanClient, jest.Mock>> = {}) {
  const table = new FakeTable();
  if (link) table.set('HouseholdSchedules', toLinkRow(HH, link));
  const zonneplan = client as unknown as ZonneplanClient;
  return { table, service: new ZonneplanLinkService(table.asClient(), zonneplan) };
}

const stored = (table: FakeTable) => table.get('HouseholdSchedules', HH, 'zonneplan-link');

describe('getAccessToken', () => {
  it('returns the stored token while it is valid for more than 2 minutes', async () => {
    const refresh = jest.fn();
    const { service } = setup(baseLink(), { refresh });
    await expect(service.getAccessToken(HH, { now: NOW })).resolves.toBe('at-1');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('refreshes shortly before expiry and stores the rotated pair', async () => {
    const refresh = jest.fn(async () => ({ accessToken: 'at-2', refreshToken: 'rt-2', expiresAt: '2026-10-26T13:00:00.000Z' }));
    const { table, service } = setup(baseLink({ accessTokenExpiresAt: new Date(NOW.getTime() + 60 * 1000).toISOString() }), { refresh });

    await expect(service.getAccessToken(HH, { now: NOW })).resolves.toBe('at-2');
    expect(refresh).toHaveBeenCalledWith('rt-1');
    expect(stored(table)).toMatchObject({ accessToken: 'at-2', refreshToken: 'rt-2' });
  });

  it('uses the pair another invocation stored when the ETag no longer matches', async () => {
    const { table, service } = setup(baseLink({ accessTokenExpiresAt: NOW.toISOString() }));
    const refresh = jest.fn(async () => {
      // Another invocation rotates the token while our refresh is in flight
      table.set('HouseholdSchedules', toLinkRow(HH, baseLink({ accessToken: 'at-other', refreshToken: 'rt-other' })));
      return { accessToken: 'at-mine', refreshToken: 'rt-mine', expiresAt: '2026-10-26T13:00:00.000Z' };
    });
    (service as any).zonneplan = { refresh };

    await expect(service.getAccessToken(HH, { now: NOW })).resolves.toBe('at-other');
    expect(stored(table)).toMatchObject({ refreshToken: 'rt-other' });
  });

  it('uses a token rotated meanwhile when our refresh is rejected', async () => {
    const { table, service } = setup(baseLink({ accessTokenExpiresAt: NOW.toISOString() }));
    (service as any).zonneplan = {
      refresh: jest.fn(async () => {
        table.set('HouseholdSchedules', toLinkRow(HH, baseLink({ accessToken: 'at-other', refreshToken: 'rt-other' })));
        throw new ZonneplanError('AUTH_EXPIRED', 'invalid_grant');
      })
    };

    await expect(service.getAccessToken(HH, { now: NOW })).resolves.toBe('at-other');
    expect(stored(table).status).toBe('linked');
  });

  it('marks the link expired when the refresh is rejected and nothing changed', async () => {
    const refresh = jest.fn(async () => {
      throw new ZonneplanError('AUTH_EXPIRED', 'invalid_grant');
    });
    const { table, service } = setup(baseLink({ accessTokenExpiresAt: NOW.toISOString() }), { refresh });

    await expect(service.getAccessToken(HH, { now: NOW })).rejects.toMatchObject({ code: 'AUTH_EXPIRED' });
    expect(stored(table).status).toBe('expired');
  });

  it('does not expire the link when Zonneplan is merely unavailable', async () => {
    const refresh = jest.fn(async () => {
      throw new ZonneplanError('ZONNEPLAN_UNAVAILABLE', 'timeout');
    });
    const { table, service } = setup(baseLink({ accessTokenExpiresAt: NOW.toISOString() }), { refresh });

    await expect(service.getAccessToken(HH, { now: NOW })).rejects.toMatchObject({ code: 'ZONNEPLAN_UNAVAILABLE' });
    expect(stored(table).status).toBe('linked');
  });

  it('refuses when not linked or already expired', async () => {
    await expect(setup(null).service.getAccessToken(HH, { now: NOW })).rejects.toBeInstanceOf(LinkError);
    await expect(setup(baseLink({ status: 'expired' })).service.getAccessToken(HH, { now: NOW })).rejects.toMatchObject({
      code: 'AUTH_EXPIRED'
    });
  });
});

describe('markExpired', () => {
  it('calls onExpired once, not on every later failure', async () => {
    const { service } = setup(baseLink());
    const onExpired = jest.fn(async () => undefined);
    service.onExpired = onExpired;

    await service.markExpired(HH, NOW);
    await service.markExpired(HH, NOW);
    expect(onExpired).toHaveBeenCalledTimes(1);
  });
});

describe('login', () => {
  const tokens = { accessToken: 'at-new', refreshToken: 'rt-new', expiresAt: '2026-10-26T13:00:00.000Z' };

  it('auto-selects the single charger and vehicle and deletes the pending login', async () => {
    const { table, service } = setup(null, {
      requestOtp: jest.fn(async () => ({ authSession: 'sess', codeVerifier: 'verifier' })),
      submitOtp: jest.fn(async () => tokens),
      listChargePoints: jest.fn(async () => [{ connectionUuid: 'conn-1', chargePointUuid: 'cp-1', label: 'Laadpaal' }]),
      getChargePoint: jest.fn(async () => ({ vehicles: [{ vehicleUuid: 'veh-1', label: 'Model 3' }] }))
    });

    const { loginId } = await service.startLogin(HH, 'a@b.nl', NOW);
    const link = await service.completeLogin(HH, loginId, '123456', 'dev-1', NOW);

    expect(link).toMatchObject({ status: 'linked', chargePointUuid: 'cp-1', connectionUuid: 'conn-1', vehicleUuid: 'veh-1' });
    expect(stored(table)).toMatchObject({ accessToken: 'at-new', refreshToken: 'rt-new' });
    expect(table.get('HouseholdSchedules', HH, `zonneplan-login:${loginId}`)).toBeNull();
  });

  it('leaves the choice open when there are several chargers or vehicles', async () => {
    const { service } = setup(null, {
      requestOtp: jest.fn(async () => ({ authSession: 'sess', codeVerifier: 'verifier' })),
      submitOtp: jest.fn(async () => tokens),
      listChargePoints: jest.fn(async () => [
        { connectionUuid: 'conn-1', chargePointUuid: 'cp-1', label: 'Oprit' },
        { connectionUuid: 'conn-2', chargePointUuid: 'cp-2', label: 'Werk' }
      ]),
      getChargePoint: jest.fn(async () => ({
        vehicles: [
          { vehicleUuid: 'veh-1', label: 'A' },
          { vehicleUuid: 'veh-2', label: 'B' }
        ]
      }))
    });

    const { loginId } = await service.startLogin(HH, 'a@b.nl', NOW);
    const link = await service.completeLogin(HH, loginId, '123456', 'dev-1', NOW);
    expect(link.chargePointUuid).toBeNull();
    expect(link.vehicleUuid).toBeNull();
  });

  it('rejects a login attempt older than 15 minutes', async () => {
    const { service } = setup(null, { requestOtp: jest.fn(async () => ({ authSession: 'sess', codeVerifier: 'verifier' })) });
    const { loginId } = await service.startLogin(HH, 'a@b.nl', NOW);
    const later = new Date(NOW.getTime() + 16 * 60 * 1000);
    await expect(service.completeLogin(HH, loginId, '123456', 'dev-1', later)).rejects.toMatchObject({ code: 'LOGIN_EXPIRED' });
  });
});

describe('toView', () => {
  it('never exposes tokens', () => {
    const view = ZonneplanLinkService.toView(baseLink(), { ...emptyPlugSession(), connected: true, lastCheckedAt: NOW.toISOString() });
    const json = JSON.stringify(view);
    expect(json).not.toContain('at-1');
    expect(json).not.toContain('rt-1');
    expect(view).toMatchObject({ status: 'linked', carConnected: true, selectedChargePointUuid: 'cp-1' });
  });

  it('reports not_linked without a link', () => {
    expect(ZonneplanLinkService.toView(null, null)).toMatchObject({ status: 'not_linked', carConnected: null });
  });
});
