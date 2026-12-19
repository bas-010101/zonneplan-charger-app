import { EntityStore } from '../clients/entity-store';
import { ZonneplanClient } from '../clients/zonneplan-client';
import { PushSender } from '../clients/push-sender';
import { HouseholdService } from '../services/household-service';
import { DeviceTokenService } from '../services/device-token-service';
import { WeeklyScheduleService } from '../services/weekly-schedule-service';
import { ZonneplanLinkService } from '../services/zonneplan-link-service';
import { PlugSessionStore } from '../services/plug-session-store';
import { ChargePlanService } from '../services/charge-plan-service';
import { AdjustmentService } from '../services/adjustment-service';
import { SavingsService } from '../services/savings-service';
import { notifyHouseholdOfPlanEvent } from '../services/charger-notifier';
import { HomeAssistantClient } from '../clients/home-assistant-client';
import { LaadService } from '../services/laad-service';
import { PriceSlot } from '../planning/laden';
import { getSettings } from './settings';

let laadService: LaadService | null | undefined;
/** Prices per household, fetched at most every 30 minutes */
const priceCache = new Map<string, { at: number; prices: PriceSlot[] }>();
const PRICE_CACHE_MS = 30 * 60_000;

let store: EntityStore | undefined;

/** Hand the opened store to the request handlers and the poll job (called once by server/main.ts) */
export function initDependencies(entityStore: EntityStore): void {
  store = entityStore;
  laadService = undefined;
}

/** Development instances (POLLING_ENABLED=false) read Home Assistant but never change the charger */
function pollingEnabled() {
  try {
    return getSettings().pollingEnabled;
  } catch {
    return true;
  }
}

/** Laadsturing settings, or null when not configured (or in tests that load no settings) */
function ladenSettings() {
  try {
    return getSettings().laden;
  } catch {
    return null;
  }
}

/** Services wired to the process-wide store; cheap to call per request */
export function getDependencies() {
  if (!store) {
    throw new Error('Dependencies not initialised; call initDependencies() at start-up');
  }
  const tableClient = store;

  const zonneplanClient = new ZonneplanClient();
  const deviceTokenService = new DeviceTokenService(tableClient);
  const weeklyScheduleService = new WeeklyScheduleService(tableClient);
  const zonneplanLinkService = new ZonneplanLinkService(tableClient, zonneplanClient);
  const plugSessionStore = new PlugSessionStore(tableClient);
  const adjustmentService = new AdjustmentService(tableClient);
  const push = () => ({ deviceTokenService, pushSender: new PushSender() });
  zonneplanLinkService.onExpired = async (apiKeyHash) => {
    await notifyHouseholdOfPlanEvent(apiKeyHash, { kind: 'link_expired' }, null, push());
  };

  const chargePlanService = new ChargePlanService({
    zonneplanClient,
    zonneplanLinkService,
    weeklyScheduleService,
    plugSessionStore,
    loadAdjustments: (apiKeyHash, now) => adjustmentService.listActive(apiKeyHash, now),
    adoptFromZonneplan: (apiKeyHash, localDateTime, now) => adjustmentService.adoptFromZonneplan(apiKeyHash, localDateTime, now),
    notify: async (apiKeyHash, effect, context) => {
      await notifyHouseholdOfPlanEvent(apiKeyHash, effect, context, push());
    },
    log: (message) => console.log(message)
  });

  const savingsService = new SavingsService({
    table: tableClient,
    getQuarterHourPrices: (apiKeyHash, connectionUuid) =>
      zonneplanLinkService.withAccessToken(apiKeyHash, (token) => zonneplanClient.getQuarterHourPrices(token, connectionUuid)),
    log: (message) => console.log(message)
  });

  // One laadsturing per process: it keeps the charger ids it read and runs its work one step at a time
  if (laadService === undefined) {
    const laden = ladenSettings();
    laadService = laden
      ? new LaadService({
          settings: laden,
          ha: new HomeAssistantClient(laden.haUrl, laden.haToken),
          store: tableClient,
          getPrices: async (apiKeyHash) => {
            const cached = priceCache.get(apiKeyHash);
            if (cached && Date.now() - cached.at < PRICE_CACHE_MS) return cached.prices;
            const link = await zonneplanLinkService.getLink(apiKeyHash);
            const connectionUuid = link?.priceConnectionUuid ?? link?.connectionUuid;
            if (!link || link.status !== 'linked' || !connectionUuid) return null;
            const prices = await zonneplanLinkService.withAccessToken(apiKeyHash, (token) => zonneplanClient.getQuarterHourPrices(token, connectionUuid));
            priceCache.set(apiKeyHash, { at: Date.now(), prices });
            return prices;
          },
          notify: async (apiKeyHash, title, body, excludeDeviceId, extra) => {
            const devices = await deviceTokenService.getPushTargetsForHousehold(apiKeyHash, excludeDeviceId);
            if (devices.length === 0) return;
            const result = await new PushSender().sendToMultipleDevices(devices, PushSender.createTextPayload(apiKeyHash, 'laden', title, body, extra));
            for (const deviceId of result.gone) await deviceTokenService.deleteDevice(apiKeyHash, deviceId);
          },
          log: (message) => console.log(message),
          dryRun: !pollingEnabled()
        })
      : null;
  }

  return {
    laadService,
    store,
    householdService: new HouseholdService(tableClient),
    deviceTokenService,
    weeklyScheduleService,
    zonneplanClient,
    zonneplanLinkService,
    plugSessionStore,
    adjustmentService,
    chargePlanService,
    savingsService
  };
}
