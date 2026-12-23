import { getApiKey, getDeviceId, getDeviceName } from './local-storage';

// Same origin as the app (the instance serves both); VITE_BACKEND_URL only to point a dev build elsewhere
const BASE_URL = import.meta.env.VITE_BACKEND_URL ?? '';

export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: { code: string; message: string };
}

async function request<T>(path: string, init: RequestInit = {}): Promise<ApiResponse<T>> {
  const apiKey = getApiKey();
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(apiKey ? { 'X-API-Key': apiKey } : {}),
      ...(init.headers || {})
    }
  });
  const body = (await res.json().catch(() => ({}))) as ApiResponse<T>;
  if (!res.ok && !body.error) {
    return { success: false, error: { code: 'NETWORK_ERROR', message: `Request failed (${res.status})` } };
  }
  return body;
}

export interface Moment {
  day: string;
  time: string;
}

export interface RegisterDeviceResponse {
  deviceId: string;
  registeredAt: string;
  householdStatus: string;
  weeklySchedule: { moments: Moment[]; autoPlanningEnabled: boolean };
}

/** Register this device's Web Push subscription with the household (spec 004 US3) */
export function registerDevice(subscription: PushSubscriptionJSON): Promise<ApiResponse<RegisterDeviceResponse>> {
  return request('/api/register-device', {
    method: 'POST',
    body: JSON.stringify({
      deviceId: getDeviceId(),
      subscription,
      deviceName: getDeviceName(),
      deviceOS: 'web'
    })
  });
}

/** The instance's VAPID public key, needed to subscribe to Web Push */
export function getPushPublicKey(): Promise<ApiResponse<{ publicKey: string }>> {
  return request('/api/push/public-key');
}

export interface WeeklyScheduleResponse {
  moments: Moment[];
  autoPlanningEnabled: boolean;
  lastModifiedBy: string;
  lastModifiedAt: string;
  nextMoment: { localDateTime: string; at: string } | null;
}

export function getWeeklySchedule(): Promise<ApiResponse<WeeklyScheduleResponse>> {
  return request('/api/household/weekly-schedule');
}

/** Replace the whole schedule; a 409 comes back with success=false and the current version in data */
export function putWeeklySchedule(
  moments: Moment[],
  autoPlanningEnabled: boolean,
  expectedLastModifiedAt?: string
): Promise<ApiResponse<WeeklyScheduleResponse>> {
  return request('/api/household/weekly-schedule', {
    method: 'PUT',
    body: JSON.stringify({ deviceId: getDeviceId(), moments, autoPlanningEnabled, expectedLastModifiedAt })
  });
}

export interface ZonneplanLinkView {
  status: 'not_linked' | 'linked' | 'expired';
  email: string | null;
  chargePoints: { chargePointUuid: string; label: string }[];
  selectedChargePointUuid: string | null;
  vehicles: { vehicleUuid: string; label: string }[];
  selectedVehicleUuid: string | null;
  carConnected: boolean | null;
  lastCheckedAt: string | null;
}

/** Step 1 of linking Zonneplan: the backend asks Zonneplan to email a code */
export function startZonneplanLogin(email: string): Promise<ApiResponse<{ loginId: string; expiresAt: string }>> {
  return request('/api/zonneplan/login/start', { method: 'POST', body: JSON.stringify({ email }) });
}

/** Step 2: submit the emailed code; returns the link (never tokens) */
export function completeZonneplanLogin(loginId: string, code: string): Promise<ApiResponse<ZonneplanLinkView>> {
  return request('/api/zonneplan/login/complete', {
    method: 'POST',
    body: JSON.stringify({ loginId, code, deviceId: getDeviceId() })
  });
}

export function getZonneplanLink(): Promise<ApiResponse<ZonneplanLinkView>> {
  return request('/api/zonneplan/link');
}

export function putZonneplanLinkSettings(
  chargePointUuid: string | null,
  vehicleUuid: string | null
): Promise<ApiResponse<ZonneplanLinkView>> {
  return request('/api/zonneplan/link/settings', {
    method: 'PUT',
    body: JSON.stringify({ deviceId: getDeviceId(), chargePointUuid, vehicleUuid })
  });
}

export function deleteZonneplanLink(): Promise<ApiResponse<ZonneplanLinkView>> {
  return request('/api/zonneplan/link', { method: 'DELETE' });
}

export interface PlanOccurrence {
  localDateTime: string;
  at: string;
  source: 'schedule' | 'one-off';
  skipped: boolean;
  isTarget: boolean;
  adjustmentId?: string;
  /** Schedule occurrence before a manual target: does not count (spec 003 FR-009) */
  overridden?: boolean;
  /** Manual moment entered in this app or adopted from the Zonneplan app (spec 003 US3) */
  origin?: 'app' | 'zonneplan';
}

/** What a plug-in session adds: Wh, 0 for no plan, or 'full' (spec 009) */
export type ChargeAmount = number | 'full';

/** The slider and the bar of a connected car with a known capacity */
export interface ChargeView {
  capacityWh: number;
  addedWh: number;
  amount: ChargeAmount;
  origin: 'default' | 'app' | 'zonneplan';
}

export interface PlanView {
  target: {
    localDateTime: string;
    at: string;
    source: 'schedule' | 'one-off';
    adjustmentId?: string;
    origin?: 'app' | 'zonneplan';
  } | null;
  appliedTarget: string | null;
  /** The session's amount and progress; null when not connected or the capacity is unknown (spec 009) */
  charge: ChargeView | null;
  /** Current plug-in session, sent back with setChargeAmount; null when not connected */
  sessionStartedAt: string | null;
  carConnected: boolean | null;
  planStatus: 'none' | 'pending' | 'applied' | 'failed' | 'cleared';
  zonneplanPlanEnd: string | null;
  changedInZonneplanApp: boolean;
  autoPlanningEnabled: boolean;
  linkStatus: 'not_linked' | 'linked' | 'expired';
  occurrences: PlanOccurrence[];
  lastCheckedAt: string | null;
}

export function getChargePlan(): Promise<ApiResponse<PlanView>> {
  return request('/api/charge-plan');
}

/**
 * Skip an upcoming moment or set the manual moment; returns the updated plan.
 * `expectedTarget` (skip from the home screen) makes the backend refuse with CONFLICT when the target moved meanwhile.
 */
export function createAdjustment(kind: 'skip' | 'one-off', localDateTime: string, expectedTarget?: string): Promise<ApiResponse<PlanView>> {
  return request('/api/charge-plan/adjustments', {
    method: 'POST',
    body: JSON.stringify({ deviceId: getDeviceId(), kind, localDateTime, ...(expectedTarget ? { expectedTarget } : {}) })
  });
}

/** The slider: set this session's charge percentage; Zonneplan follows a moment later (spec 006). Returns the updated plan */
export function setChargeAmount(amountWh: ChargeAmount, sessionStartedAt: string): Promise<ApiResponse<PlanView>> {
  return request('/api/charge-plan/amount', {
    method: 'PUT',
    body: JSON.stringify({ deviceId: getDeviceId(), amountWh, sessionStartedAt })
  });
}

/** Undo a skip or remove a one-off moment; returns the updated plan */
export function deleteAdjustment(adjustmentId: string): Promise<ApiResponse<PlanView>> {
  return request(`/api/charge-plan/adjustments/${encodeURIComponent(adjustmentId)}`, {
    method: 'DELETE',
    body: JSON.stringify({ deviceId: getDeviceId() })
  });
}

export interface TestNotificationResponse {
  event: 'plan_set' | 'no_target';
  deviceCount: number;
  successCount: number;
  failureCount: number;
}

/** Ask the backend to push a sample "laadplan ingesteld" notification to every household device (live push test) */
export function sendTestNotification(): Promise<ApiResponse<TestNotificationResponse>> {
  return request('/api/test-notification', {
    method: 'POST',
    body: JSON.stringify({})
  });
}

/** What the last charge session saved and the household's total (spec 008 contracts/savings-api.md); money in cents, energy in Wh */
export interface SavingsView {
  total: { since: string; savedCents: number; energyWh: number; sessionCount: number };
  lastSession: {
    chargingStart: string;
    chargingEnd: string;
    energyWh: number;
    actualCents: number | null;
    actualAvgCentsPerKwh: number | null;
    directCents: number | null;
    directAvgCentsPerKwh: number | null;
    /** null = unknown; negative = more expensive than charging straight away */
    savedCents: number | null;
    savedPercentage: number | null;
  } | null;
}

/** The last session's saving and the running total */
export function getSavings(): Promise<ApiResponse<SavingsView>> {
  return request('/api/savings');
}

/** "Totaal teller resetten": the total starts again at € 0,00 from today, for the whole household */
export function resetSavings(): Promise<ApiResponse<SavingsView>> {
  return request('/api/savings/reset', {
    method: 'POST',
    body: JSON.stringify({ deviceId: getDeviceId() })
  });
}

export type LaadModus = 'slim' | 'zon' | 'goedkoop' | 'direct' | 'uit';
export type CarId = 'twingo' | 'kia';

export interface LaadSlot {
  start: string;
  end: string;
  price: number;
}

/** Laadsturing via Home Assistant (GET /api/laden); `enabled: false` on an instance without it */
export interface LaadView {
  enabled: true;
  cars: { id: CarId; name: string; alwaysFull: boolean; batteryKwh: number; minCurrentA: number; defaultSocPct: number | null }[];
  car: CarId;
  carDetected: boolean;
  directCurrentA: number;
  cheapBelowEur: number | null;
  expectedSolarKwh: number | null;
  mode: LaadModus;
  kiaTargetPct: number;
  readyTime: string;
  readyDate: string | null;
  deadline: string;
  sessionCost: { kwh: number; solarKwh: number; costEur: number; directCostEur: number | null; savedEur: number | null } | null;
  totals: { since: string; sessions: number; kwh: number; solarKwh: number; costEur: number; savedEur: number } | null;
  history: { car: CarId; start: string; end: string; kwh: number; solarKwh: number; costEur: number; directCostEur: number | null }[];
  socPct: number | null;
  socEstimated: boolean;
  socInputPct: number | null;
  connected: boolean;
  sessionStartedAt: string | null;
  readings: {
    chargerMode: string | null;
    chargePowerW: number | null;
    sessionEnergyWh: number | null;
    gridImportW: number | null;
    gridExportW: number | null;
    socPct: number | null;
    solarPeakW?: number | null;
    solarPeakAt?: string | null;
  } | null;
  currentA: number | null;
  maxCurrentA: number;
  reason: string | null;
  plannedSlots: LaadSlot[];
  neededKwh: number | null;
  solarAvailable: boolean;
  prices: { start: string; end: string; eurPerKwh: number }[];
  solarForecast: { start: string; kw: number }[];
  done: boolean;
  lastCheckedAt: string | null;
  lastError: string | null;
}

export function getLaden(): Promise<ApiResponse<LaadView | { enabled: false }>> {
  return request('/api/laden');
}

export function putLaden(choice: { car?: CarId; mode?: LaadModus; kiaTargetPct?: number; readyTime?: string; readyDate?: string | null; socPct?: number | null; directCurrentA?: number; cheapBelowEur?: number | null }): Promise<ApiResponse<LaadView>> {
  return request('/api/laden', { method: 'PUT', body: JSON.stringify({ deviceId: getDeviceId(), ...choice }) });
}
