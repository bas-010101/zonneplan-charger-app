import { StoredEntity } from '../clients/entity-store';
import { CarId } from '../config/laden-settings';
import { LaadModus, PriceSlot } from '../planning/laden';

export const LAAD_SESSIE_ROW_KEY = 'laad-sessie';

/** What was read from Home Assistant in the last tick */
export interface LaadReadings {
  chargerMode: string | null;
  chargePowerW: number | null;
  sessionEnergyWh: number | null;
  gridImportW: number | null;
  gridExportW: number | null;
  socPct: number | null;
  /** Highest forecast solar power (W) for the rest of today and tomorrow, and the start of that half hour */
  solarPeakW?: number | null;
  solarPeakAt?: string | null;
  /** When Home Assistant last got a state of charge from the car */
  socUpdatedAt?: string | null;
  /** Plug sensors of the cars that have one: on/off and when that last changed */
  carPlugs?: Partial<Record<CarId, { on: boolean; changedAt: string | null; away?: boolean; off?: boolean }>>;
}

/**
 * The household's choices (kept across plug-ins) plus the memory of the current plug-in session.
 * Saved as one JSON document in the ChargerStatus table.
 */
export interface LaadSessie {
  /** Choices; a new plug-in starts with the last ones */
  car: CarId;
  mode: LaadModus;
  kiaTargetPct: number;
  readyTime: string;
  /** Day the car must be ready ("YYYY-MM-DD"); null = the next readyTime. Holds for one plug-in */
  readyDate: string | null;
  /** Current for the Direct mode per car, chosen in the app; missing = the charger's maximum */
  directCurrentA: Partial<Record<CarId, number>>;
  /** Always charge at full power when the quarter's price (€/kWh incl. tax) is at or below this; null = off */
  cheapBelowEur: number | null;

  connected: boolean;
  sessionStartedAt: string | null;
  /** Cheapest mode: the chosen quarters, and how much energy they were chosen for */
  plannedSlots: PriceSlot[];
  plannedForWh: number | null;
  /** Last current sent to the charger, and when */
  lastCurrentA: number | null;
  lastSetAt: string | null;
  /** Recent "available for the car" values in W, to smooth passing clouds */
  solarSamples: { at: string; w: number }[];
  lastAuthorizeAt: string | null;
  lastReadings: LaadReadings | null;
  lastCheckedAt: string | null;
  lastReason: string | null;
  lastError: string | null;
  /** The plug-in push message went out */
  pluggedInNotified: boolean;
  /** The goal of this session is met (Kia at its target, or the charger says the car is full) */
  done: boolean;
  /** State of charge entered in the app for a car without a sensor (Twingo), and the session energy at that moment */
  socInputPct: number | null;
  socInputAtWh: number | null;
  /** Last state of charge the car itself reported (Kia), the session energy at that moment and when it came in */
  socSensor: { pct: number; atWh: number; at: string | null } | null;
  /** Device that made the last change, for the push text */
  changedByName: string | null;
  /** The car drew power this session, and the "charging started" moment was handled (pushed or quiet hours) */
  chargingSeen: boolean;
  /** The "full" push went out this session */
  fullNotified: boolean;
  /** Secret for the choice buttons in this session's push messages; null when not plugged in */
  actionToken: string | null;
  /** The app set 0 A this session (a pause), so a "finished" charger may need a resume to start again */
  pausedByApp: boolean;
  /** A choice was made: try one resume if the charger sits in "finished" */
  resumeRequested: boolean;
  lastResumeAt: string | null;
  /** The last current set followed the sun (for the update-interval hold) */
  lastDecisionSolar: boolean;
  /** The household picked the car this plug-in: no automatic choice any more */
  carManual: boolean;
  /** The car was chosen automatically this plug-in */
  carDetected: boolean;
  lastUnplugAt: string | null;
  /** The car changed after the plug-in message went out: tell the household */
  carCorrected: boolean;
  /** Costs of this plug-in: energy from the grid and from the sun, what the grid part cost, and grid energy without a price */
  cost: SessionCost;
  /** Session energy at the last tick, to count what came in since */
  lastEnergyWh: number | null;
  /** Prices from the plug-in moment on, to compare with charging straight away */
  plugInPrices: PriceSlot[];
}

export interface SessionCost {
  gridWh: number;
  solarWh: number;
  costEur: number;
  unpricedWh: number;
}

export const LAAD_HISTORIE_ROW_KEY = 'laad-historie';
export const LAAD_TELLER_ROW_KEY = 'laad-teller';

/** Running totals since the first plug-in with the app: never trimmed like the history */
export interface LaadTeller {
  since: string;
  sessions: number;
  kwh: number;
  solarKwh: number;
  costEur: number;
  savedEur: number;
}

/** A finished plug-in, for the cost overview */
export interface LaadHistorieItem {
  car: CarId;
  start: string;
  end: string;
  kwh: number;
  solarKwh: number;
  costEur: number;
  /** What charging straight away at full power would have cost; null without prices */
  directCostEur: number | null;
}

export interface LaadSessieRow extends StoredEntity {
  json: string;
}

export function defaultLaadSessie(defaults: { readyTime: string; kiaTargetPct: number }): LaadSessie {
  return {
    car: 'twingo',
    mode: 'goedkoop',
    kiaTargetPct: defaults.kiaTargetPct,
    readyTime: defaults.readyTime,
    readyDate: null,
    directCurrentA: {},
    cheapBelowEur: null,
    connected: false,
    sessionStartedAt: null,
    plannedSlots: [],
    plannedForWh: null,
    lastCurrentA: null,
    lastSetAt: null,
    solarSamples: [],
    lastAuthorizeAt: null,
    lastReadings: null,
    lastCheckedAt: null,
    lastReason: null,
    lastError: null,
    pluggedInNotified: false,
    done: false,
    socInputPct: null,
    socInputAtWh: null,
    socSensor: null,
    changedByName: null,
    chargingSeen: false,
    fullNotified: false,
    actionToken: null,
    pausedByApp: false,
    resumeRequested: false,
    lastResumeAt: null,
    lastDecisionSolar: false,
    carManual: false,
    carDetected: false,
    lastUnplugAt: null,
    carCorrected: false,
    cost: { gridWh: 0, solarWh: 0, costEur: 0, unpricedWh: 0 },
    lastEnergyWh: null,
    plugInPrices: []
  };
}

export function toLaadSessieRow(apiKeyHash: string, sessie: LaadSessie): LaadSessieRow {
  return { partitionKey: apiKeyHash, rowKey: LAAD_SESSIE_ROW_KEY, json: JSON.stringify(sessie) };
}

/** Row → object; fields added in later versions get their defaults */
export function fromLaadSessieRow(row: LaadSessieRow | null, defaults: { readyTime: string; kiaTargetPct: number }): LaadSessie {
  const base = defaultLaadSessie(defaults);
  if (!row?.json) return base;
  try {
    return { ...base, ...(JSON.parse(row.json) as Partial<LaadSessie>) };
  } catch {
    return base;
  }
}
