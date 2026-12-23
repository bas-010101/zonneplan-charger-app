import axios, { AxiosInstance } from 'axios';
import { createHash, randomBytes } from 'node:crypto';
import { LocalDateTime, fromZonneplanTime } from '../planning/local-time';

/**
 * Client for Zonneplan's (unofficial) app API, as used by fsaris/home-assistant-zonneplan-one.
 * The only module that knows Zonneplan's URLs and payloads — see docs/zonneplan-api.md.
 * It sets/removes the dynamic charge plan only; it never starts, stops or boosts charging (FR-014).
 */

export type CarState = 'connected' | 'disconnected' | 'unknown';

/**
 * Zonneplan `state.state` values we have seen, and what they mean for plug-in detection.
 * Anything not listed is 'unknown' and never opens or closes a plug-in session (research §4).
 * Fill in from the live probe (scripts/zonneplan-probe.ts, task T013).
 */
export const CHARGE_POINT_STATES: Record<string, 'connected' | 'disconnected'> = {
  // Live probe 2026-10-22: no car plugged in. The previous session (start_time, active vehicle) and
  // plan stay visible in this state, so they are not plug-in signals.
  Standby: 'disconnected',
  // Live probe 2026-10-22: plugged in, not charging (e.g. right after the plan was removed)
  VehicleDetected: 'connected',
  // Live probe 2026-10-22: plugged in and charging
  Charging: 'connected'
};

/** Zonneplan stores the percentage to add in tenths of a percent: 1000 = 100% (spec 002 research §5, spec 006 research §1) */
const TENTHS_PER_PERCENT = 10;

export type ZonneplanErrorCode = 'INVALID_CODE' | 'AUTH_EXPIRED' | 'RATE_LIMITED' | 'ZONNEPLAN_UNAVAILABLE';

/** Error with a code callers can branch on (login errors, expired auth, rate limits, outages) */
export class ZonneplanError extends Error {
  constructor(
    public readonly code: ZonneplanErrorCode,
    message: string,
    public readonly retryAfterSeconds?: number
  ) {
    super(message);
    this.name = 'ZonneplanError';
  }
}

export interface ZonneplanTokens {
  accessToken: string;
  refreshToken: string;
  /** ISO UTC */
  expiresAt: string;
}

export interface ChargePointRef {
  connectionUuid: string;
  chargePointUuid: string;
  label: string;
}

export interface VehicleRef {
  vehicleUuid: string;
  label: string;
  /** The car's normal charging power in W (`charge_standard_power_in_w`); fallback speed for direct charging (spec 008) */
  chargeStandardPowerW?: number | null;
  /** Usable battery capacity in Wh (`battery_capacity_useable_wh`); the top of the charge slider (spec 009) */
  batteryCapacityWh?: number | null;
}

/** The linked vehicle, or the only vehicle when none is linked; undefined when it cannot be told which one charges */
export function selectVehicle(vehicles: VehicleRef[], vehicleUuid: string | null): VehicleRef | undefined {
  return vehicleUuid ? vehicles.find((v) => v.vehicleUuid === vehicleUuid) : vehicles.length === 1 ? vehicles[0] : undefined;
}

/** Zonneplan's own figures for the current session, raw from `contracts[0].meta`; null in Standby (spec 008 research §1) */
export interface SessionMeta {
  costTotal: number | null;
  chargedEnergy: number | null;
  averageCostInCents: number | null;
  flexResult: number | null;
  timeline: unknown[] | null;
}

/** One quarter-hour of the household's electricity price, incl. tax, in €·10⁻⁷ per kWh (spec 008 research §2) */
export interface PriceQuarter {
  /** ISO UTC */
  start: string;
  /** ISO UTC */
  end: string;
  price: number;
}

export interface ChargePointObservation {
  carState: CarState;
  rawState: string | null;
  canSchedule: boolean | null;
  /** End of the plan currently active at Zonneplan, as Dutch wall clock (Zonneplan sends ISO UTC) */
  activePlanEnd: LocalDateTime | null;
  /** Percentage of the battery the active plan adds (desired_additional_battery_percentage / 10), or null */
  activePlanPercentage: number | null;
  sessionStartTime: string | null;
  /** state.plugged_in_at as sent by Zonneplan: set while plugged in; a new value means a new plug-in */
  pluggedInAt: string | null;
  vehicles: VehicleRef[];
  /** Wh delivered in the current session; 0 when unplugged (spec 008) */
  energyDeliveredWh: number;
  /** Charging power right now in W */
  powerW: number;
  sessionMeta: SessionMeta;
  /** Raw `contracts[0].state` for logging and the probe script */
  rawStateObject: Record<string, unknown>;
}

interface HttpResult {
  status: number;
  data: any;
  headers: Record<string, any>;
}

/**
 * Map `contracts[0].state` to connected / disconnected / unknown. `plugged_in_at` is the primary
 * signal (set while a car is plugged in, null otherwise — live probe 2026-10-22); the state table
 * is the fallback.
 */
export function classifyState(state: Record<string, any> | undefined | null): CarState {
  if (!state || state.connectivity_state === false) return 'unknown';
  if (typeof state.plugged_in_at === 'string' && state.plugged_in_at) return 'connected';
  const raw = typeof state.state === 'string' ? state.state : undefined;
  return (raw && CHARGE_POINT_STATES[raw]) || 'unknown';
}

/** Fresh PKCE verifier/challenge pair (S256) for one login attempt */
/** Zonneplan's tenths of a percent → percent; null when the plan has no percentage */
function fromZonneplanPercentage(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value / TENTHS_PER_PERCENT : null;
}

/** A finite number, or null */
function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** A number above 0, or null: a capacity of 0 is as good as unknown */
function positiveOrNull(value: unknown): number | null {
  const number = numberOrNull(value);
  return number !== null && number > 0 ? number : null;
}

function createPkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(96).toString('base64url').slice(0, 128);
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

function retryAfter(headers: Record<string, any>): number | undefined {
  const value = Number(headers?.['retry-after']);
  return Number.isFinite(value) ? value : undefined;
}

export class ZonneplanClient {
  private readonly http: AxiosInstance;

  constructor(http?: AxiosInstance) {
    this.http =
      http ??
      axios.create({
        baseURL: process.env.ZONNEPLAN_API_BASE_URL || 'https://app-api.zonneplan.nl',
        timeout: process.env.ZONNEPLAN_API_TIMEOUT_MS ? parseInt(process.env.ZONNEPLAN_API_TIMEOUT_MS, 10) : 15000
      });
  }

  /** Step 1 of the login: Zonneplan emails a one-time code. Keep the verifier server-side. */
  async requestOtp(email: string, sourceName = 'Zonneplan Charger App'): Promise<{ authSession: string; codeVerifier: string }> {
    const { codeVerifier, codeChallenge } = createPkcePair();
    const res = await this.send('POST', '/oauth/authorize-challenge', {
      response_type: 'code',
      email,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      source_name: sourceName.slice(0, 255)
    });

    // HTTP 403 with otp_required is the expected success path
    if ((res.status === 403 || res.status < 300) && res.data?.otp_required && res.data?.auth_session) {
      return { authSession: res.data.auth_session, codeVerifier };
    }
    throw this.unavailable('authorize-challenge', res);
  }

  /** Step 2+3 of the login: submit the emailed code and exchange the authorization code for tokens */
  async submitOtp(authSession: string, otp: string, codeVerifier: string): Promise<ZonneplanTokens> {
    const res = await this.send('POST', '/oauth/authorize-challenge', { auth_session: authSession, otp });
    if (res.status >= 400 && res.status < 500) {
      throw new ZonneplanError('INVALID_CODE', 'Zonneplan rejected the code');
    }
    if (res.status >= 300 || !res.data?.authorization_code) {
      throw this.unavailable('authorize-challenge (otp)', res);
    }

    const token = await this.send('POST', '/oauth/token', {
      grant_type: 'authorization_code',
      code: res.data.authorization_code,
      code_verifier: codeVerifier
    });
    if (token.status >= 400 && token.status < 500) {
      throw new ZonneplanError('INVALID_CODE', 'Zonneplan rejected the authorization code');
    }
    return this.toTokens(token);
  }

  /** Exchange a refresh token for a new pair; the refresh token rotates */
  async refresh(refreshToken: string): Promise<ZonneplanTokens> {
    const res = await this.send('POST', '/oauth/token', { grant_type: 'refresh_token', refresh_token: refreshToken });
    if (res.status >= 400 && res.status < 500 && res.status !== 429) {
      throw new ZonneplanError('AUTH_EXPIRED', `Refresh rejected (${res.status})`);
    }
    return this.toTokens(res);
  }

  /** All active charge-point contracts on the account (research §3) */
  async listChargePoints(accessToken: string): Promise<ChargePointRef[]> {
    const data = await this.getData(accessToken, '/user-accounts/me');
    const now = Date.now();
    const result: ChargePointRef[] = [];
    for (const group of data?.address_groups ?? []) {
      for (const connection of group?.connections ?? []) {
        for (const contract of connection?.contracts ?? []) {
          if (contract?.type !== 'charge_point_installation') continue;
          if (contract.end_date && new Date(contract.end_date).getTime() < now) continue;
          result.push({ connectionUuid: connection.uuid, chargePointUuid: contract.uuid, label: contract.label || 'Laadpaal' });
        }
      }
    }
    return result;
  }

  /**
   * The account's connections with the types of their active contracts. Used to find the electricity
   * connection for prices when the household has no Zonneplan charger (laadsturing via Home Assistant).
   */
  async listConnections(accessToken: string): Promise<{ uuid: string; contractTypes: string[] }[]> {
    const data = await this.getData(accessToken, '/user-accounts/me');
    const now = Date.now();
    const result: { uuid: string; contractTypes: string[] }[] = [];
    for (const group of data?.address_groups ?? []) {
      for (const connection of group?.connections ?? []) {
        if (typeof connection?.uuid !== 'string') continue;
        const contractTypes = (connection?.contracts ?? [])
          .filter((c: any) => !c?.end_date || new Date(c.end_date).getTime() >= now)
          .map((c: any) => String(c?.type ?? ''));
        result.push({ uuid: connection.uuid, contractTypes });
      }
    }
    return result;
  }

  /** Current charger state, active plan and vehicles */
  async getChargePoint(accessToken: string, ref: { connectionUuid: string; chargePointUuid: string }): Promise<ChargePointObservation> {
    const data = await this.getData(accessToken, `/connections/${ref.connectionUuid}/charge-points/${ref.chargePointUuid}`);
    const state = data?.contracts?.[0]?.state ?? {};
    const meta = data?.contracts?.[0]?.meta ?? {};
    return {
      carState: classifyState(state),
      rawState: typeof state.state === 'string' ? state.state : null,
      canSchedule: typeof state.can_schedule === 'boolean' ? state.can_schedule : null,
      activePlanEnd: fromZonneplanTime(state.dynamic_charging_user_constraints?.desired_end_time),
      activePlanPercentage: fromZonneplanPercentage(state.dynamic_charging_user_constraints?.desired_additional_battery_percentage),
      sessionStartTime: state.charge_point_session?.start_time ?? null,
      pluggedInAt: state.plugged_in_at ?? null,
      vehicles: (data?.vehicles ?? []).map((v: any) => ({
        vehicleUuid: v.uuid,
        label: v.label || v.uuid,
        chargeStandardPowerW: numberOrNull(v.charge_standard_power_in_w),
        batteryCapacityWh: positiveOrNull(v.battery_capacity_useable_wh)
      })),
      energyDeliveredWh: numberOrNull(state.energy_delivered_session) ?? 0,
      powerW: numberOrNull(state.power_actual) ?? 0,
      sessionMeta: {
        costTotal: numberOrNull(meta.session_charging_cost_total),
        chargedEnergy: numberOrNull(meta.session_charged_energy),
        averageCostInCents: numberOrNull(meta.session_average_cost_in_cents),
        flexResult: numberOrNull(meta.session_flex_result),
        timeline: Array.isArray(meta.charge_timeline) ? meta.charge_timeline : null
      },
      rawStateObject: state
    };
  }

  /** Quarter-hour prices incl. tax from 24 h ago to the end of today, tomorrow once published (spec 008 research §2) */
  async getQuarterHourPrices(accessToken: string, connectionUuid: string): Promise<PriceQuarter[]> {
    // Only the /api-prefixed path knows this chart; without the prefix Zonneplan answers "Invalid chart type."
    const data = await this.getData(accessToken, `/api/connections/${connectionUuid}/consumer-prices/charts/electricity-quarter-hourly`);
    const result: PriceQuarter[] = [];
    for (const point of data?.chart?.series?.prices ?? []) {
      const price = numberOrNull(point?.price_tax_included?.amount);
      const start = new Date(point?.start_date);
      const end = new Date(point?.end_date);
      if (price === null || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) continue;
      result.push({ start: start.toISOString(), end: end.toISOString(), price });
    }
    return result;
  }

  /** Set (or replace) the dynamic charge plan: add `percentage` of the battery before endTime ("YYYY-MM-DD HH:mm:00", Europe/Amsterdam) */
  async setChargePlan(
    accessToken: string,
    ref: { connectionUuid: string; chargePointUuid: string },
    endTime: string,
    vehicleUuid: string | null,
    percentage: number
  ): Promise<void> {
    const body: Record<string, unknown> = {
      user_constraints: { desired_end_time: endTime, unit: 'percentage', value: Math.round(percentage * TENTHS_PER_PERCENT) }
    };
    if (vehicleUuid) body.vehicle = { vehicle_uuid: vehicleUuid };
    await this.postAction(accessToken, ref, 'start_dynamic_charging_session', body);
  }

  /** Remove the plan: stop a running dynamic session (may not exist), then reset the schedule */
  async removeChargePlan(accessToken: string, ref: { connectionUuid: string; chargePointUuid: string }): Promise<void> {
    try {
      await this.postAction(accessToken, ref, 'stop_dynamic_charging_session', {});
    } catch (error) {
      // A plan scheduled for later has nothing to stop; Zonneplan answers 4xx. Auth and rate limits still count.
      if (!(error instanceof ZonneplanError) || error.code !== 'ZONNEPLAN_UNAVAILABLE') throw error;
    }
    await this.postAction(accessToken, ref, 'reset_schedule', {});
  }

  private async postAction(
    accessToken: string,
    ref: { connectionUuid: string; chargePointUuid: string },
    action: string,
    body: Record<string, unknown>
  ): Promise<void> {
    const path = `/connections/${ref.connectionUuid}/charge-points/${ref.chargePointUuid}/actions/${action}`;
    const res = await this.send('POST', path, body, accessToken);
    this.throwOnDataError(path, res);
  }

  /** GET a data endpoint and unwrap Zonneplan's `{data: ...}` envelope */
  private async getData(accessToken: string, path: string): Promise<any> {
    const res = await this.send('GET', path, undefined, accessToken);
    this.throwOnDataError(path, res);
    return res.data?.data;
  }

  private throwOnDataError(path: string, res: HttpResult): void {
    if (res.status === 401) throw new ZonneplanError('AUTH_EXPIRED', `Zonneplan returned 401 for ${path}`);
    if (res.status === 429) throw new ZonneplanError('RATE_LIMITED', `Zonneplan rate limit for ${path}`, retryAfter(res.headers));
    if (res.status >= 400) throw this.unavailable(path, res);
  }

  private toTokens(res: HttpResult): ZonneplanTokens {
    if (res.status === 429) throw new ZonneplanError('RATE_LIMITED', 'Zonneplan rate limit on token endpoint', retryAfter(res.headers));
    if (res.status >= 300 || !res.data?.access_token || !res.data?.refresh_token) {
      throw this.unavailable('oauth/token', res);
    }
    const expiresIn = Number(res.data.expires_in) || 3600;
    return {
      accessToken: res.data.access_token,
      refreshToken: res.data.refresh_token,
      expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString()
    };
  }

  private unavailable(what: string, res: HttpResult): ZonneplanError {
    return new ZonneplanError('ZONNEPLAN_UNAVAILABLE', `Unexpected Zonneplan response for ${what}: HTTP ${res.status}`);
  }

  /** One HTTP call; statuses are handled by the caller, network failures become ZONNEPLAN_UNAVAILABLE */
  private async send(method: 'GET' | 'POST', url: string, data?: unknown, accessToken?: string): Promise<HttpResult> {
    try {
      const res = await this.http.request({
        method,
        url,
        data,
        validateStatus: () => true,
        headers: {
          'content-type': 'application/json;charset=utf-8',
          'x-app-version': process.env.ZONNEPLAN_APP_VERSION || '5.10.1',
          'x-app-environment': 'production',
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {})
        }
      });
      return { status: res.status, data: res.data, headers: (res.headers ?? {}) as Record<string, any> };
    } catch (error: any) {
      throw new ZonneplanError('ZONNEPLAN_UNAVAILABLE', `Zonneplan request failed: ${error?.code ?? error?.message ?? 'unknown'}`);
    }
  }
}
