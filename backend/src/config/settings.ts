import { LadenSettings, loadLadenSettings } from './laden-settings';

/**
 * Instance settings, read and checked once at start (spec 004 FR-003/FR-004, contracts/configuration.md).
 * main.ts refuses to start while there are errors, so the rest of the code can rely on getSettings().
 */
export interface Settings {
  householdApiKey: string;
  /** https URL phones use; VAPID subject and absolute links. Optional, but iPhone push needs it */
  publicUrl?: string;
  dataDir: string;
  port: number;
  /** Take the client IP from X-Forwarded-For (only behind our own proxy or tunnel) */
  trustProxy: boolean;
  /** Poll Zonneplan every 5 minutes; off for a development instance next to the real one */
  pollingEnabled: boolean;
  vapidPublicKey?: string;
  vapidPrivateKey?: string;
  /** Built PWA served next to the API */
  publicDir: string;
  /** Image build time; polling waits while the clock is earlier (Pi without RTC before NTP sync) */
  buildTime?: Date;
  /** Zaptec steering through Home Assistant; null keeps the original Zonneplan charge plans */
  laden: LadenSettings | null;
}

export const MIN_HOUSEHOLD_KEY_LENGTH = 32;

/** Parse the environment into settings plus every problem found, so all of them are reported at once */
export function loadSettings(env: NodeJS.ProcessEnv = process.env): { settings: Settings; errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const value = (name: string) => (env[name] ?? '').trim() || undefined;
  const flag = (name: string, fallback: boolean) => {
    const raw = (value(name) ?? String(fallback)).toLowerCase();
    if (!['true', 'false', '1', '0'].includes(raw)) {
      errors.push(`[config] ${name} must be true or false, got "${value(name)}"`);
    }
    return raw === 'true' || raw === '1';
  };

  const householdApiKey = value('HOUSEHOLD_API_KEY') ?? '';
  if (!householdApiKey) {
    errors.push('[config] HOUSEHOLD_API_KEY is missing. Generate one with: openssl rand -hex 32');
  } else if (householdApiKey.length < MIN_HOUSEHOLD_KEY_LENGTH) {
    errors.push(`[config] HOUSEHOLD_API_KEY is ${householdApiKey.length} characters; at least ${MIN_HOUSEHOLD_KEY_LENGTH} are required`);
  }

  const publicUrl = value('PUBLIC_URL')?.replace(/\/+$/, '');
  if (!publicUrl) {
    warnings.push('[config] warning: PUBLIC_URL is not set; push notifications to iPhones will not work');
  } else if (!/^https:\/\/[^/]+/.test(publicUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(publicUrl)) {
    errors.push(`[config] PUBLIC_URL must start with https:// (or be http://localhost for development), got "${publicUrl}"`);
  }

  const port = Number(value('PORT') ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    errors.push(`[config] PORT must be a number between 1 and 65535, got "${value('PORT')}"`);
  }

  const trustProxy = flag('TRUST_PROXY', false);
  const pollingEnabled = flag('POLLING_ENABLED', true);

  const vapidPublicKey = value('VAPID_PUBLIC_KEY');
  const vapidPrivateKey = value('VAPID_PRIVATE_KEY');
  if (!!vapidPublicKey !== !!vapidPrivateKey) {
    errors.push('[config] Set both VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY, or neither');
  }

  const ladenResult = loadLadenSettings(env);
  errors.push(...ladenResult.errors);

  const buildTimeRaw = value('BUILD_TIME');
  const buildTime = buildTimeRaw && !Number.isNaN(Date.parse(buildTimeRaw)) ? new Date(buildTimeRaw) : undefined;

  return {
    settings: {
      householdApiKey,
      publicUrl,
      dataDir: value('DATA_DIR') ?? '/data',
      port,
      trustProxy,
      pollingEnabled,
      vapidPublicKey,
      vapidPrivateKey,
      publicDir: value('PUBLIC_DIR') ?? '/app/public',
      buildTime,
      laden: ladenResult.laden
    },
    errors,
    warnings
  };
}

let current: Settings | undefined;

/** Store the validated settings (main.ts, tests) */
export function setSettings(settings: Settings): void {
  current = settings;
}

/** Validated settings; throws when called before start-up loaded them */
export function getSettings(): Settings {
  if (!current) throw new Error('Settings not loaded; call setSettings() at start-up');
  return current;
}
