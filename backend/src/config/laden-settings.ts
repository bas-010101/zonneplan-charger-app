/**
 * Settings for steering a Zaptec charger through Home Assistant ("laadsturing").
 * Turned on by setting HA_URL and HA_TOKEN; without them the instance keeps the original Zonneplan behaviour.
 * The defaults are the entity ids of the household this fork was made for; every one can be overridden.
 */

export type CarId = 'twingo' | 'kia';

export interface CarConfig {
  id: CarId;
  name: string;
  /** Usable battery capacity */
  batteryWh: number;
  /** Lowest current per phase the car accepts */
  minCurrentA: number;
  /** Highest current per phase the car draws (its on-board charger) */
  maxCurrentA: number;
  /** HA sensor with the state of charge in %, when the car reports one */
  socEntity?: string;
  /** HA binary sensor that is on while the car's charge cable is plugged in, when the car reports one */
  plugEntity?: string;
  /** HA device tracker of the car: a cable plugged in while the car is not home is another charger */
  locationEntity?: string;
  /** HA binary sensor that is on while the car charges (a second sign that it is at the charger) */
  chargingEntity?: string;
  /** State of charge to plan with when the car reports none and none was entered */
  defaultSocPct?: number;
  /** The car always charges to full; no percentage to choose */
  alwaysFull: boolean;
}

export interface LadenSettings {
  haUrl: string;
  haToken: string;
  entities: {
    /** binary_sensor with the attributes `id` (charger) and `installation_id` */
    chargerInfo: string;
    /** Button that makes a charger in "finished" start again */
    resumeButton: string;
    /** sensor: disconnected / connected_requesting / connected_charging / connected_finished */
    chargerMode: string;
    /** sensor in W */
    chargePower: string;
    /** sensor in kWh: energy of the running session */
    sessionEnergy: string;
    /** sensor in kW: power taken from the grid */
    gridImport: string;
    /** sensor in kW: power fed back to the grid */
    gridExport: string;
    /** Solcast sensor for today, with the `detailedForecast` attribute */
    forecastToday: string;
    /** Solcast sensor for tomorrow, with the `detailedForecast` attribute */
    forecastTomorrow: string;
  };
  /** The solar mode is only offered when some half hour of the rest of today or tomorrow is forecast to reach this power */
  solarMinPeakW: number;
  /** Highest current per phase the charger may deliver */
  maxCurrentA: number;
  /** Number of phases the charger always uses (a Zaptec Go 1 cannot switch to one phase) */
  phases: number;
  /** Volts per phase, for current ↔ power */
  voltage: number;
  /** Share of the energy from the wall that ends up in the battery */
  efficiency: number;
  /** Solar mode starts once at least this much surplus is available, topping up the minimum current from the grid */
  solarStartW: number;
  /** Least time between two current changes in solar mode (Zaptec advises 15 minutes) */
  solarUpdateMs: number;
  /** "HH:mm" the car must be ready by in the cheapest mode, unless the household picks another time */
  defaultReadyTime: string;
  /** Above this state of charge a car charges slower; the planner gives that part more time */
  taperFromPct: number;
  /** How much longer the part above taperFromPct takes (2 = half speed) */
  taperFactor: number;
  /** Default share for the Kia */
  defaultKiaTargetPct: number;
  /** No "charging started" push from this hour until quietUntilHour (local time) */
  quietFromHour: number;
  /** Slim mode: what the house uses itself (W) and how much of the Solcast forecast to count on */
  houseBaseLoadW: number;
  /** Pick the car by itself: a car whose plug sensor turns on is the one at the charger, else the car without a sensor */
  autoDetectCar: boolean;
  /** How long to wait for a car's plug sensor after plug-in before deciding, and how long a late report may still correct it */
  carDetectWaitMs: number;
  carDetectCorrectMs: number;
  /** A car whose GPS is further than this from zone.home is not at the home charger */
  homeRadiusM: number;
  /** Energy tax excl. VAT (€/kWh) and the VAT factor: fed-back sun earns price / VAT minus the tax */
  energyTaxEur: number;
  vatFactor: number;
  solarForecastFactor: number;
  quietUntilHour: number;
  cars: CarConfig[];
}

const READY_TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function isReadyTime(value: unknown): value is string {
  return typeof value === 'string' && READY_TIME.test(value);
}

/** Parse the laadsturing settings; null when HA_URL and HA_TOKEN are both absent */
export function loadLadenSettings(env: NodeJS.ProcessEnv): { laden: LadenSettings | null; errors: string[] } {
  const errors: string[] = [];
  const value = (name: string) => (env[name] ?? '').trim() || undefined;
  const number = (name: string, fallback: number, min: number, max: number) => {
    const raw = value(name);
    if (raw === undefined) return fallback;
    const parsed = Number(raw.replace(',', '.'));
    if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
      errors.push(`[config] ${name} must be a number between ${min} and ${max}, got "${raw}"`);
      return fallback;
    }
    return parsed;
  };

  const haUrl = value('HA_URL')?.replace(/\/+$/, '');
  const haToken = value('HA_TOKEN');
  if (!haUrl && !haToken) return { laden: null, errors };
  if (!haUrl) errors.push('[config] HA_TOKEN is set but HA_URL is missing, e.g. http://192.168.2.46:8123');
  if (!haToken) errors.push('[config] HA_URL is set but HA_TOKEN is missing: create a long-lived access token in your HA profile');
  if (haUrl && !/^https?:\/\/[^/]+/.test(haUrl)) errors.push(`[config] HA_URL must start with http:// or https://, got "${haUrl}"`);

  const defaultReadyTime = value('DEFAULT_READY_TIME') ?? '06:00';
  if (!isReadyTime(defaultReadyTime)) errors.push(`[config] DEFAULT_READY_TIME must be HH:mm, got "${defaultReadyTime}"`);

  const chargerMax = number('CHARGER_MAX_CURRENT', 13, 6, 32);
  const laden: LadenSettings = {
    haUrl: haUrl ?? '',
    haToken: haToken ?? '',
    entities: {
      chargerInfo: value('HA_ENTITY_CHARGER') ?? 'binary_sensor.zaptec_lader_charger',
      resumeButton: value('HA_ENTITY_RESUME_BUTTON') ?? 'button.zaptec_lader_hervat_het_opladen',
      chargerMode: value('HA_ENTITY_CHARGER_MODE') ?? 'sensor.zaptec_lader_opladermodus',
      chargePower: value('HA_ENTITY_CHARGE_POWER') ?? 'sensor.zaptec_lader_laadvermogen',
      sessionEnergy: value('HA_ENTITY_SESSION_ENERGY') ?? 'sensor.zaptec_lader_totale_laadsessie',
      gridImport: value('HA_ENTITY_GRID_IMPORT') ?? 'sensor.electricity_meter_energieverbruik',
      gridExport: value('HA_ENTITY_GRID_EXPORT') ?? 'sensor.electricity_meter_energieproductie',
      forecastToday: value('HA_ENTITY_FORECAST_TODAY') ?? 'sensor.solcast_pv_forecast_voorspelling_vandaag',
      forecastTomorrow: value('HA_ENTITY_FORECAST_TOMORROW') ?? 'sensor.solcast_pv_forecast_voorspelling_morgen'
    },
    solarMinPeakW: number('SOLAR_MIN_PEAK_KW', 1.5, 0, 50) * 1000,
    maxCurrentA: chargerMax,
    phases: number('CHARGER_PHASES', 3, 1, 3),
    voltage: number('GRID_VOLTAGE', 230, 200, 250),
    efficiency: number('CHARGE_EFFICIENCY', 0.9, 0.5, 1),
    solarStartW: number('SOLAR_START_W', 1500, 0, 20000),
    solarUpdateMs: number('SOLAR_UPDATE_MINUTES', 15, 1, 120) * 60_000,
    defaultReadyTime: isReadyTime(defaultReadyTime) ? defaultReadyTime : '06:00',
    defaultKiaTargetPct: number('KIA_DEFAULT_TARGET', 80, 10, 100),
    taperFromPct: number('TAPER_FROM_PCT', 80, 50, 100),
    taperFactor: number('TAPER_FACTOR', 2, 1, 5),
    quietFromHour: number('QUIET_FROM_HOUR', 22, 0, 23),
    houseBaseLoadW: number('HOUSE_BASE_LOAD_W', 400, 0, 10000),
    autoDetectCar: value('AUTO_DETECT_CAR') !== 'false',
    carDetectWaitMs: number('CAR_DETECT_WAIT_MINUTES', 2, 0, 30) * 60_000,
    carDetectCorrectMs: number('CAR_DETECT_CORRECT_MINUTES', 30, 0, 240) * 60_000,
    homeRadiusM: number('HOME_RADIUS_M', 500, 50, 50_000),
    energyTaxEur: number('ENERGY_TAX_EUR', 0.09161, 0, 1),
    vatFactor: 1 + number('VAT_PCT', 21, 0, 50) / 100,
    solarForecastFactor: number('SOLAR_FORECAST_FACTOR', 0.8, 0.1, 1.5),
    quietUntilHour: number('QUIET_UNTIL_HOUR', 6, 0, 23),
    cars: [
      {
        id: 'twingo',
        name: value('TWINGO_NAME') ?? 'Twingo',
        batteryWh: number('TWINGO_BATTERY_KWH', 22, 5, 200) * 1000,
        minCurrentA: number('TWINGO_MIN_CURRENT', 8, 6, 16),
        maxCurrentA: number('TWINGO_MAX_CURRENT', 8, 6, 32),
        defaultSocPct: number('TWINGO_DEFAULT_SOC', 10, 0, 100),
        alwaysFull: true
      },
      {
        id: 'kia',
        name: value('KIA_NAME') ?? 'Kia Niro',
        batteryWh: number('KIA_BATTERY_KWH', 64.8, 5, 200) * 1000,
        minCurrentA: number('KIA_MIN_CURRENT', 6, 6, 16),
        maxCurrentA: number('KIA_MAX_CURRENT', chargerMax, 6, 32),
        socEntity: value('KIA_SOC_ENTITY') ?? 'sensor.niro_ev_battery_level',
        plugEntity: value('KIA_PLUG_ENTITY') ?? 'binary_sensor.niro_ev_battery_plug',
        locationEntity: value('KIA_LOCATION_ENTITY') ?? 'device_tracker.niro_location',
        chargingEntity: value('KIA_CHARGING_ENTITY') ?? 'binary_sensor.niro_ev_battery_charge',
        alwaysFull: false
      }
    ]
  };
  return { laden, errors };
}
