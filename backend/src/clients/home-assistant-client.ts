import axios, { AxiosInstance } from 'axios';

/** One entity as Home Assistant's REST API returns it */
export interface HaState {
  entity_id: string;
  state: string;
  attributes: Record<string, any>;
  last_changed?: string;
  last_updated?: string;
}

export class HomeAssistantError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
    this.name = 'HomeAssistantError';
  }
}

/**
 * Minimal Home Assistant REST client (https://developers.home-assistant.io/docs/api/rest/):
 * read entity states and call services. The long-lived token is a secret: never logged.
 */
export class HomeAssistantClient {
  private http: AxiosInstance;

  constructor(baseUrl: string, token: string, timeoutMs = 10_000) {
    this.http = axios.create({
      baseURL: baseUrl,
      timeout: timeoutMs,
      validateStatus: () => true,
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }
    });
  }

  /** State of one entity; null when HA does not know it */
  async getState(entityId: string): Promise<HaState | null> {
    const res = await this.send('GET', `/api/states/${encodeURIComponent(entityId)}`);
    if (res.status === 404) return null;
    this.check(res.status, `state of ${entityId}`);
    return res.data as HaState;
  }

  /** Call a service, e.g. callService('zaptec', 'limit_current', { installation_id, available_current: 6 }) */
  async callService(domain: string, service: string, data: Record<string, unknown>): Promise<void> {
    const res = await this.send('POST', `/api/services/${domain}/${service}`, data);
    this.check(res.status, `${domain}.${service}`);
  }

  private check(status: number, what: string) {
    if (status === 401 || status === 403) throw new HomeAssistantError(`Home Assistant refused the token (${status}) for ${what}`, status);
    if (status >= 400) throw new HomeAssistantError(`Home Assistant answered ${status} for ${what}`, status);
  }

  private async send(method: 'GET' | 'POST', url: string, data?: unknown) {
    try {
      return await this.http.request({ method, url, data });
    } catch (error: any) {
      throw new HomeAssistantError(`Home Assistant not reachable: ${error?.code ?? error?.message ?? 'unknown'}`);
    }
  }
}

/** Numeric state, or null for unknown / unavailable / missing */
export function numericState(state: HaState | null): number | null {
  if (!state) return null;
  const value = Number(state.state);
  return state.state === '' || !Number.isFinite(value) ? null : value;
}

/**
 * Power in W or energy in Wh, whatever unit the sensor reports (W/kW/MW, Wh/kWh/MWh).
 * Without a unit attribute `fallbackKilo` says whether the number is in kilo units.
 */
export function baseUnitState(state: HaState | null, fallbackKilo: boolean): number | null {
  const value = numericState(state);
  if (value === null) return null;
  const unit = String(state?.attributes?.unit_of_measurement ?? '').trim();
  const factor = /^M/.test(unit) ? 1_000_000 : /^k/i.test(unit) ? 1000 : unit ? 1 : fallbackKilo ? 1000 : 1;
  return Math.round(value * factor);
}
