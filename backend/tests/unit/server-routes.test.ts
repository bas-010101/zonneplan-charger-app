import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { createApp, AppEnv } from '../../src/server/app';
import { openStore, EntityStore } from '../../src/clients/entity-store';
import { initDependencies } from '../../src/config/dependencies';
import { loadSettings, setSettings, Settings } from '../../src/config/settings';
import { loadOrCreateVapidKeys } from '../../src/config/vapid';
import { HouseholdService } from '../../src/services/household-service';
import { toSessionResultRow } from '../../src/models/savings';

const KEY = 'k'.repeat(64);
const SUBSCRIPTION = { endpoint: 'https://push.example/abc', expirationTime: null, keys: { p256dh: 'BPx_y-1', auth: 'k8J' } };

describe('HTTP routes (Hono app, no network)', () => {
  let publicDir: string;
  let store: EntityStore;
  let settings: Settings;
  let app: Hono<AppEnv>;

  beforeAll(() => {
    publicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'charger-public-'));
    fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><title>app</title>');
    fs.mkdirSync(path.join(publicDir, 'assets'));
    fs.writeFileSync(path.join(publicDir, 'assets', 'x.js'), 'console.log(1)');
  });

  afterAll(() => fs.rmSync(publicDir, { recursive: true, force: true }));

  beforeEach(() => {
    settings = { ...loadSettings({ HOUSEHOLD_API_KEY: KEY, PUBLIC_URL: 'https://laden.example.nl' }).settings, publicDir };
    setSettings(settings);
    store = openStore(':memory:');
    initDependencies(store);
    app = createApp(settings);
  });

  beforeEach(async () => {
    await loadOrCreateVapidKeys(store, settings);
  });

  afterEach(() => store.close());

  it('reports health without a key and without household data', async () => {
    const res = await app.request('/api/health');
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.data).toEqual({ status: 'ok', version: expect.any(String),
      buildTime: null, dataWritable: true, lastPollAt: null, lastPollOk: null });
  });

  it('rejects an API call without a key', async () => {
    const res = await app.request('/api/charge-plan');
    expect(res.status).toBe(401);
    expect(((await res.json()) as any).error.code).toBe('INVALID_API_KEY');
  });

  it('answers unknown API paths with a JSON 404, not the app shell', async () => {
    const res = await app.request('/api/nope');
    expect(res.status).toBe(404);
    expect(((await res.json()) as any).error.code).toBe('NOT_FOUND');
  });

  it('serves the app shell for client-side routes, uncached', async () => {
    const res = await app.request('/plan');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<title>app</title>');
    expect(res.headers.get('cache-control')).toBe('no-cache');
  });

  it('serves hashed assets as immutable', async () => {
    const res = await app.request('/assets/x.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('immutable');
  });

  describe('on the open internet (US2)', () => {
    async function register(headers: Record<string, string>) {
      return app.request('/api/register-device', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ deviceId: 'phone-1', deviceName: 'Phone', subscription: SUBSCRIPTION })
      });
    }

    beforeEach(async () => {
      app = createApp({ ...settings, trustProxy: true });
      expect((await register({ 'x-api-key': KEY })).status).toBe(200);
    });

    it('ignores a key in the query string', async () => {
      const res = await app.request(`/api/charge-plan?apiKey=${KEY}`);
      expect(res.status).toBe(401);
      expect((await app.request('/api/charge-plan', { headers: { 'x-api-key': KEY } })).status).toBe(200);
    });

    it('locks an IP out after 10 wrong keys, even with the right key, but not other IPs or health', async () => {
      const from = (ip: string, key: string) => ({ 'x-api-key': key, 'x-forwarded-for': `203.0.113.7, ${ip}` });
      for (let i = 0; i < 10; i++) {
        expect((await app.request('/api/charge-plan', { headers: from('9.9.9.9', 'wrong') })).status).toBe(401);
      }

      const blocked = await app.request('/api/charge-plan', { headers: from('9.9.9.9', KEY) });
      expect(blocked.status).toBe(429);
      expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(((await blocked.json()) as any).error.code).toBe('TOO_MANY_ATTEMPTS');

      expect((await app.request('/api/charge-plan', { headers: from('8.8.8.8', KEY) })).status).toBe(200);
      expect((await app.request('/api/health', { headers: from('9.9.9.9', KEY) })).status).toBe(200);
    });

    it('counts wrong keys on register-device too', async () => {
      for (let i = 0; i < 10; i++) {
        expect((await register({ 'x-api-key': 'wrong', 'x-forwarded-for': '9.9.9.9' })).status).toBe(401);
      }
      expect((await register({ 'x-api-key': KEY, 'x-forwarded-for': '9.9.9.9' })).status).toBe(429);
    });

    it('sets basic security headers on API and app responses', async () => {
      for (const path of ['/api/health', '/plan']) {
        const res = await app.request(path);
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
        expect(res.headers.get('referrer-policy')).toBe('no-referrer');
      }
    });
  });

  describe('PUT /api/charge-plan/amount (spec 009)', () => {
    async function put(body: unknown, key: string | null = KEY) {
      return app.request('/api/charge-plan/amount', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', ...(key ? { 'x-api-key': key } : {}) },
        body: JSON.stringify(body)
      });
    }

    it('requires the API key', async () => {
      expect((await put({ deviceId: 'd', amountWh: 5000, sessionStartedAt: 'x' }, null)).status).toBe(401);
    });

    it('rejects missing fields with 400 and a choice without a connected car with 409', async () => {
      const register = await app.request('/api/register-device', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': KEY },
        body: JSON.stringify({ deviceId: 'd', deviceName: 'Phone', subscription: SUBSCRIPTION })
      });
      expect(register.status).toBe(200);

      const missing = await put({ deviceId: 'd', amountWh: 5000 });
      expect(missing.status).toBe(400);
      expect(((await missing.json()) as any).error.code).toBe('MISSING_REQUIRED_FIELD');

      const noCar = await put({ deviceId: 'd', amountWh: 5000, sessionStartedAt: '2026-11-01T17:00:00.000Z' });
      expect(noCar.status).toBe(409);
      expect(((await noCar.json()) as any).error.code).toBe('CONFLICT');
    });
  });

  describe('savings (spec 008)', () => {
    const json = { 'content-type': 'application/json', 'x-api-key': KEY };

    beforeEach(async () => {
      const register = await app.request('/api/register-device', {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ deviceId: 'd', deviceName: 'Telefoon', subscription: SUBSCRIPTION })
      });
      expect(register.status).toBe(200);
    });

    it('requires the API key', async () => {
      expect((await app.request('/api/savings')).status).toBe(401);
      expect((await app.request('/api/savings/reset', { method: 'POST', headers: { 'x-api-key': 'f'.repeat(64) }, body: '{}' })).status).toBe(401);
    });

    it('starts with a total from today and no last session', async () => {
      const res = await app.request('/api/savings', { headers: { 'x-api-key': KEY } });
      expect(res.status).toBe(200);
      const data = ((await res.json()) as any).data;
      expect(data).toEqual({ total: { since: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), savedCents: 0, energyWh: 0, sessionCount: 0 }, lastSession: null });
    });

    it('shows the last session in the contract shape', async () => {
      const apiKeyHash = HouseholdService.hashApiKey(KEY);
      await store.upsertEntity(
        'ChargerStatus',
        toSessionResultRow(apiKeyHash, {
          sessionStartedAt: '2026-11-01T17:00:00.000Z',
          finishedAt: '2026-11-02T06:00:00.000Z',
          chargingStart: '2026-11-02T00:00:00.000Z',
          chargingEnd: '2026-11-02T04:30:00.000Z',
          energyWh: 28400,
          actualCents: 511,
          actualSource: 'calculated',
          directCents: 853,
          savedCents: 342,
          powerW: 7400,
          powerSource: 'observed',
          counted: true,
          stillChargingAtLastCheck: false
        })
      );
      const data = ((await (await app.request('/api/savings', { headers: { 'x-api-key': KEY } })).json()) as any).data;
      expect(data.lastSession).toEqual({
        chargingStart: '2026-11-02T00:00:00.000Z',
        chargingEnd: '2026-11-02T04:30:00.000Z',
        energyWh: 28400,
        actualCents: 511,
        actualAvgCentsPerKwh: 18,
        directCents: 853,
        directAvgCentsPerKwh: 30,
        savedCents: 342,
        savedPercentage: 40
      });
    });

    it('resets with a deviceId and rejects a reset without one', async () => {
      const missing = await app.request('/api/savings/reset', { method: 'POST', headers: json, body: '{}' });
      expect(missing.status).toBe(400);
      expect(((await missing.json()) as any).error.code).toBe('MISSING_REQUIRED_FIELD');

      const ok = await app.request('/api/savings/reset', { method: 'POST', headers: json, body: JSON.stringify({ deviceId: 'd' }) });
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as any).data.total).toMatchObject({ savedCents: 0, energyWh: 0, sessionCount: 0 });
    });
  });

  describe('Web Push registration (US3)', () => {
    async function post(body: unknown) {
      return app.request('/api/register-device', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': KEY },
        body: JSON.stringify(body)
      });
    }

    it('gives the VAPID public key for the household key before any device registered, never the private key', async () => {
      // A fresh instance: the first device needs the key to subscribe, and only then registers
      const res = await app.request('/api/push/public-key', { headers: { 'x-api-key': KEY } });
      expect(res.status).toBe(200);
      const body: any = await res.json();
      expect(body.data.publicKey).toMatch(/^[A-Za-z0-9_-]{80,}$/);
      expect(JSON.stringify(body)).not.toMatch(/private/i);
      expect((await post({ deviceId: 'phone-1', deviceName: 'Phone', subscription: SUBSCRIPTION })).status).toBe(200);

      expect((await app.request('/api/push/public-key')).status).toBe(401);
      expect((await app.request('/api/push/public-key', { headers: { 'x-api-key': 'f'.repeat(64) } })).status).toBe(401);
    });

    it('keeps the generated key pair across restarts', async () => {
      const first = await loadOrCreateVapidKeys(store, settings);
      const second = await loadOrCreateVapidKeys(store, settings);
      expect(second).toEqual(first);
    });

    it('rejects a non-https endpoint or missing keys, and echoes no subscription back', async () => {
      const bad = await post({ deviceId: 'phone-1', deviceName: 'Phone', subscription: { ...SUBSCRIPTION, endpoint: 'http://x' } });
      expect(bad.status).toBe(400);
      expect(((await bad.json()) as any).error.code).toBe('INVALID_REQUEST');

      const missing = await post({ deviceId: 'phone-1', deviceName: 'Phone', subscription: { endpoint: SUBSCRIPTION.endpoint, keys: { p256dh: 'x' } } });
      expect(missing.status).toBe(400);
      expect(((await missing.json()) as any).error.code).toBe('MISSING_REQUIRED_FIELD');

      const ok = await post({ deviceId: 'phone-1', deviceName: 'Phone', subscription: SUBSCRIPTION });
      expect(ok.status).toBe(200);
      const data = ((await ok.json()) as any).data;
      expect(data).not.toHaveProperty('fcmToken');
      expect(data).not.toHaveProperty('subscription');
    });
  });
});
