import { EntityStore } from '../clients/entity-store';
import { HomeAssistantClient, HaState, baseUnitState, numericState } from '../clients/home-assistant-client';
import { CarConfig, CarId, LadenSettings, isReadyTime } from '../config/laden-settings';
import {
  LAAD_HISTORIE_ROW_KEY,
  LAAD_SESSIE_ROW_KEY,
  LAAD_TELLER_ROW_KEY,
  LaadHistorieItem,
  LaadTeller,
  LaadReadings,
  LaadSessie,
  LaadSessieRow,
  fromLaadSessieRow,
  toLaadSessieRow
} from '../models/laad-sessie';
import {
  Decision,
  LAAD_MODI,
  LaadModus,
  PriceSlot,
  availableForCar,
  energyNeededWh,
  chargeCostNowEur,
  feedInEur,
  deadlineFor,
  deadlineText,
  directCostEur,
  energyForKnownPrices,
  expectedSolarWh,
  priceNowEur,
  estimatedSoc,
  planningEnergyWh,
  inSlots,
  forecastPeak,
  pickCheapestSlots,
  powerAt,
  solarWorthIt,
  solarCurrent,
  targetReached
} from '../planning/laden';
import { DateTime } from 'luxon';
import { randomBytes, timingSafeEqual } from 'crypto';
import { ZONE } from '../planning/local-time';

const DAY_MS = 24 * 3_600_000;

/** Solcast `detailedForecast` lists → half hours with pv_estimate in kW, in time order */
function solarPeriods(detailedForecasts: unknown[]): { start: string; kw: number }[] {
  const result: { start: string; kw: number }[] = [];
  for (const detailed of detailedForecasts) {
    if (!Array.isArray(detailed)) continue;
    for (const period of detailed) {
      const start = Date.parse(period?.period_start);
      const kw = Number(period?.pv_estimate);
      if (!Number.isNaN(start) && Number.isFinite(kw)) result.push({ start: new Date(start).toISOString(), kw });
    }
  }
  return result.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
}

/** Smooth the solar surplus over this period, so one cloud does not stop the car */
const SOLAR_WINDOW_MS = 5 * 60_000;
/** Ask the charger to authorise a waiting session at most this often */
const AUTHORIZE_RETRY_MS = 10 * 60_000;
/** Charger modes that mean a car is plugged in */
const CONNECTED_MODES = ['connected_requesting', 'connected_charging', 'connected_finished'];

export interface LaadServiceDeps {
  settings: LadenSettings;
  ha: HomeAssistantClient;
  store: EntityStore;
  /** Quarter-hour prices (from Zonneplan); null when none can be had */
  getPrices: (apiKeyHash: string) => Promise<PriceSlot[] | null>;
  /** Push to every household device except the one that made the change */
  notify: (apiKeyHash: string, title: string, body: string, excludeDeviceId?: string, extra?: LaadPushExtra) => Promise<void>;
  log?: (message: string) => void;
  /** Read everything but never change the charger (a development instance next to the real one) */
  dryRun?: boolean;
}

export interface LaadChoice {
  car?: unknown;
  mode?: unknown;
  kiaTargetPct?: unknown;
  readyTime?: unknown;
  /** "YYYY-MM-DD" the car must be ready, or null for the next ready time */
  readyDate?: unknown;
  /** State of charge of a car without a sensor, as the household reads it on the dashboard */
  socPct?: unknown;
  /** Current for the Direct mode of the chosen car */
  directCurrentA?: unknown;
  /** Price limit (€/kWh) below which the app always charges; null switches it off */
  cheapBelowEur?: unknown;
  deviceId?: string;
  deviceName?: string;
  /** No "Laden aangepast" push (a button on a push message confirms on that phone itself) */
  silent?: boolean;
}

export class LaadChoiceError extends Error {}

/** Choice buttons on a push message (Android/Chrome; iPhone shows none and opens the app) */
export interface LaadPushExtra {
  actions: { action: LaadModus; title: string }[];
  actionToken: string;
}

/** Power above which the car counts as charging */
const CHARGING_W = 500;
/** Ready on a later day: share of full power the hours after the known prices are counted for */
const UNKNOWN_PRICE_SHARE = 0.5;
/** Finished plug-ins kept for the cost overview */
const HISTORY_MAX = 50;

/** Everything the home screen shows */
export interface LaadView {
  enabled: true;
  cars: { id: CarId; name: string; alwaysFull: boolean; batteryKwh: number; minCurrentA: number; defaultSocPct: number | null }[];
  car: CarId;
  /** The car was recognised via its plug sensor (or the lack of one) this plug-in */
  carDetected: boolean;
  /** Current the Direct mode uses for the chosen car */
  directCurrentA: number;
  cheapBelowEur: number | null;
  /** Slim mode: solar energy expected before the ready time, in kWh; null in other modes */
  expectedSolarKwh: number | null;
  mode: LaadModus;
  kiaTargetPct: number;
  readyTime: string;
  readyDate: string | null;
  /** The ready moment the plan works towards (ISO) */
  deadline: string;
  /** Costs of the current plug-in; null when no car is plugged in */
  sessionCost: { kwh: number; solarKwh: number; costEur: number; directCostEur: number | null; savedEur: number | null } | null;
  /** Finished plug-ins, newest first */
  history: LaadHistorieItem[];
  /** Totals since the first plug-in with the app; null before that */
  totals: LaadTeller | null;
  /** State of charge of the chosen car: its sensor, or the entered value plus what was charged since; null when unknown */
  socPct: number | null;
  /** socPct is an estimate from an entered value (no sensor) */
  socEstimated: boolean;
  /** The value entered for a car without a sensor, this session */
  socInputPct: number | null;
  connected: boolean;
  sessionStartedAt: string | null;
  readings: LaadReadings | null;
  currentA: number | null;
  maxCurrentA: number;
  reason: string | null;
  plannedSlots: PriceSlot[];
  neededKwh: number | null;
  /** Enough sun forecast to offer the solar mode */
  solarAvailable: boolean;
  /** Price per quarter for the coming 24 hours, € per kWh incl. tax; empty without a Zonneplan link */
  prices: { start: string; end: string; eurPerKwh: number }[];
  /** Solcast forecast per half hour for the coming 24 hours, in kW */
  solarForecast: { start: string; kw: number }[];
  done: boolean;
  lastCheckedAt: string | null;
  lastError: string | null;
}

/**
 * Laadsturing: every minute read the Zaptec charger, the P1 meter and the car from Home Assistant,
 * decide the current for the chosen mode and send it with zaptec.limit_current. Choices made in the app
 * take effect at once.
 */
export class LaadService {
  private queue: Promise<unknown> = Promise.resolve();
  private chargerIds: { chargerId: string | null; installationId: string | null } | null = null;
  /** Solcast half hours (kW) from the last tick, for the chart */
  private solarForecast: { start: string; kw: number }[] = [];

  constructor(private deps: LaadServiceDeps) {}

  /** One control step; also used right after a choice in the app */
  tick(apiKeyHash: string, now = new Date()): Promise<LaadSessie> {
    return this.serialize(() => this.tickNow(apiKeyHash, now));
  }

  /** Store the household's choices and apply them straight away */
  choose(apiKeyHash: string, choice: LaadChoice, now = new Date()): Promise<LaadSessie> {
    return this.serialize(async () => {
      const sessie = await this.load(apiKeyHash);
      const changes: string[] = [];
      const { settings } = this.deps;
      if (choice.car !== undefined) {
        if (!settings.cars.some((c) => c.id === choice.car)) throw new LaadChoiceError('Onbekende auto.');
        if (sessie.car !== choice.car) changes.push(this.car(choice.car as CarId).name);
        if (sessie.car !== choice.car) sessie.socSensor = null;
        sessie.car = choice.car as CarId;
        // The household knows best: no automatic car choice for the rest of this plug-in
        sessie.carManual = true;
      }
      if (choice.mode !== undefined) {
        if (!LAAD_MODI.includes(choice.mode as LaadModus)) throw new LaadChoiceError('Onbekende laadmodus.');
        if (choice.mode === 'zon' && sessie.mode !== 'zon' && !this.solarAvailable(sessie)) {
          throw new LaadChoiceError(`Vandaag en morgen wordt nergens ${(this.deps.settings.solarMinPeakW / 1000).toFixed(1).replace('.', ',')} kW zon voorspeld.`);
        }
        if (sessie.mode !== choice.mode) changes.push(modeName(choice.mode as LaadModus, sessie.readyTime));
        // A lower Direct current holds only while Direct stays chosen: next time Direct is full power again
        if (sessie.mode !== choice.mode) sessie.directCurrentA = {};
        sessie.mode = choice.mode as LaadModus;
      }
      if (choice.kiaTargetPct !== undefined) {
        const pct = Number(choice.kiaTargetPct);
        if (!Number.isInteger(pct) || pct < 10 || pct > 100) throw new LaadChoiceError('Kies een percentage tussen 10 en 100.');
        if (sessie.kiaTargetPct !== pct) changes.push(`${this.car('kia').name} tot ${pct}%`);
        sessie.kiaTargetPct = pct;
      }
      if (choice.readyDate !== undefined) {
        if (choice.readyDate === null) {
          sessie.readyDate = null;
        } else {
          const day = typeof choice.readyDate === 'string' ? DateTime.fromISO(choice.readyDate, { zone: ZONE }) : null;
          const today = DateTime.fromJSDate(now, { zone: ZONE }).startOf('day');
          if (!day || !day.isValid || !/^\d{4}-\d{2}-\d{2}$/.test(String(choice.readyDate)) || day < today || day > today.plus({ days: 7 })) {
            throw new LaadChoiceError('Kies een dag in de komende week.');
          }
          if (sessie.readyDate !== choice.readyDate) changes.push(`klaar op ${day.setLocale('nl').toFormat('cccc d LLLL')}`);
          sessie.readyDate = choice.readyDate as string;
        }
      }
      if (choice.readyTime !== undefined) {
        if (!isReadyTime(choice.readyTime)) throw new LaadChoiceError('Kies een tijd als 06:00.');
        if (sessie.readyTime !== choice.readyTime) changes.push(`klaar om ${choice.readyTime}`);
        sessie.readyTime = choice.readyTime;
      }
      if (choice.directCurrentA !== undefined) {
        const car = this.car(sessie.car);
        const amps = Number(choice.directCurrentA);
        if (!Number.isInteger(amps) || amps < car.minCurrentA || amps > settings.maxCurrentA) {
          throw new LaadChoiceError(`Kies een stroom tussen ${car.minCurrentA} en ${settings.maxCurrentA} A.`);
        }
        if (this.directCurrent(sessie, car) !== amps) changes.push(`direct met ${amps} A`);
        sessie.directCurrentA = { ...sessie.directCurrentA, [car.id]: amps };
      }
      if (choice.cheapBelowEur !== undefined) {
        if (choice.cheapBelowEur === null) {
          if (sessie.cheapBelowEur !== null) changes.push('geen prijsgrens');
          sessie.cheapBelowEur = null;
        } else {
          const eur = Math.round(Number(choice.cheapBelowEur) * 1000) / 1000;
          if (!Number.isFinite(eur) || eur < -1 || eur > 1) throw new LaadChoiceError('Kies een prijs tussen -1 en 1 euro per kWh.');
          if (sessie.cheapBelowEur !== eur) changes.push(`altijd laden onder ${cents(eur)}`);
          sessie.cheapBelowEur = eur;
        }
      }
      if (choice.socPct !== undefined) {
        if (choice.socPct === null) {
          sessie.socInputPct = null;
          sessie.socInputAtWh = null;
        } else {
          const pct = Number(choice.socPct);
          if (!Number.isInteger(pct) || pct < 0 || pct > 100) throw new LaadChoiceError('Kies een percentage tussen 0 en 100.');
          sessie.socInputPct = pct;
          sessie.socInputAtWh = sessie.connected ? sessie.lastReadings?.sessionEnergyWh ?? 0 : 0;
          changes.push(`${this.car(sessie.car).name} op ${pct}%`);
        }
      }
      // A new choice may change the current at once, also in solar mode, and may make a finished session go on
      sessie.lastSetAt = null;
      sessie.done = false;
      sessie.resumeRequested = sessie.mode !== 'uit';
      sessie.plannedSlots = [];
      sessie.plannedForWh = null;
      sessie.changedByName = choice.deviceName ?? null;
      await this.save(apiKeyHash, sessie);
      this.deps.log?.(`[LADEN] choice by ${choice.deviceName ?? choice.deviceId ?? '-'}: ${changes.join(', ') || 'no change'}`);

      let after = sessie;
      try {
        after = await this.tickNow(apiKeyHash, now);
      } catch {
        // Home Assistant not reachable: the choice is stored and applies at the next tick
        after = await this.load(apiKeyHash);
      }
      if (changes.length > 0 && after.connected && !choice.silent) {
        await this.notifySafely(
          apiKeyHash,
          'Laden aangepast',
          `${changes.join(', ')}${choice.deviceName ? ` (door ${choice.deviceName})` : ''}. ${after.lastReason ?? ''}`.trim(),
          choice.deviceId
        );
      }
      return after;
    });
  }

  async view(apiKeyHash: string, now = new Date()): Promise<LaadView> {
    const sessie = await this.load(apiKeyHash);
    const { settings } = this.deps;
    const car = this.car(sessie.car);
    const soc = sessie.lastReadings ? this.soc(sessie, car, sessie.lastReadings) : null;
    const needed =
      sessie.connected && sessie.lastReadings
        ? energyNeededWh(car, sessie.kiaTargetPct, soc, sessie.lastReadings.sessionEnergyWh ?? 0, settings.efficiency)
        : null;
    return {
      enabled: true,
      cars: settings.cars.map((c) => ({ id: c.id, name: c.name, alwaysFull: c.alwaysFull, batteryKwh: c.batteryWh / 1000, minCurrentA: c.minCurrentA, defaultSocPct: c.defaultSocPct ?? null })),
      car: sessie.car,
      carDetected: sessie.connected && sessie.carDetected && !sessie.carManual,
      directCurrentA: this.directCurrent(sessie, car),
      cheapBelowEur: sessie.cheapBelowEur,
      expectedSolarKwh: sessie.mode === 'slim' && sessie.connected ? Math.round(this.solarBefore(sessie, car, now) / 100) / 10 : null,
      mode: sessie.mode,
      kiaTargetPct: sessie.kiaTargetPct,
      readyTime: sessie.readyTime,
      readyDate: sessie.readyDate,
      deadline: deadlineFor(sessie.readyTime, sessie.readyDate, now).toISOString(),
      sessionCost: sessie.connected ? this.sessionCost(sessie) : null,
      history: await this.history(apiKeyHash),
      totals: await this.totals(apiKeyHash),
      socPct: soc,
      socEstimated: soc !== null && (!car.socEntity || soc !== sessie.socSensor?.pct),
      socInputPct: sessie.socInputPct,
      connected: sessie.connected,
      sessionStartedAt: sessie.sessionStartedAt,
      readings: sessie.lastReadings,
      currentA: sessie.lastCurrentA,
      maxCurrentA: settings.maxCurrentA,
      reason: sessie.lastReason,
      plannedSlots: sessie.plannedSlots.filter((s) => Date.parse(s.end) > now.getTime()),
      neededKwh: needed === null ? null : Math.round(needed / 100) / 10,
      solarAvailable: this.solarAvailable(sessie),
      prices: await this.comingPrices(apiKeyHash, now),
      solarForecast: this.solarForecast.filter(
        (p) => Date.parse(p.start) + 30 * 60_000 > now.getTime() && Date.parse(p.start) < now.getTime() + DAY_MS
      ),
      done: sessie.done,
      lastCheckedAt: sessie.lastCheckedAt,
      lastError: sessie.lastError
    };
  }

  private async tickNow(apiKeyHash: string, now: Date): Promise<LaadSessie> {
    const { settings, ha } = this.deps;
    const sessie = await this.load(apiKeyHash);
    const car = this.car(sessie.car);

    let readings: LaadReadings;
    let info: HaState | null;
    try {
      const e = settings.entities;
      const plugCars = settings.autoDetectCar ? settings.cars.filter((c) => c.plugEntity) : [];
      const optional = (id?: string) => (id ? ha.getState(id).catch(() => null) : Promise.resolve(null));
      const plugInfo = await Promise.all(
        plugCars.map((c) => Promise.all([optional(c.plugEntity), optional(c.chargingEntity), optional(c.locationEntity)]))
      );
      const homeZone = plugCars.length > 0 ? await optional('zone.home') : null;
      const [mode, power, energy, imp, exp, infoState, soc, fcToday, fcTomorrow] = await Promise.all([
        ha.getState(e.chargerMode),
        ha.getState(e.chargePower),
        ha.getState(e.sessionEnergy),
        ha.getState(e.gridImport),
        ha.getState(e.gridExport),
        ha.getState(e.chargerInfo),
        car.socEntity ? ha.getState(car.socEntity) : Promise.resolve(null),
        ha.getState(e.forecastToday).catch(() => null),
        ha.getState(e.forecastTomorrow).catch(() => null)
      ]);
      info = infoState;
      readings = {
        chargerMode: mode && !['unknown', 'unavailable'].includes(mode.state) ? mode.state : null,
        chargePowerW: baseUnitState(power, false),
        sessionEnergyWh: baseUnitState(energy, true),
        gridImportW: baseUnitState(imp, true),
        gridExportW: baseUnitState(exp, true),
        socPct: numericState(soc),
        socUpdatedAt: soc?.last_updated ?? null,
        carPlugs: Object.fromEntries(
          plugCars.flatMap((c, i) => {
            const [plug, chargingState, location] = plugInfo[i];
            // Its GPS far from home: its cable is in another charger. The zone name is not used: it can be wrong or old
            const distance = distanceM(location?.attributes, homeZone?.attributes);
            const away = distance !== null && distance > settings.homeRadiusM;
            // Cable in, or charging: either says the car is at a charger
            const signs = [plug, chargingState].filter((s): s is HaState => s?.state === 'on');
            const changedAt = signs.map((s) => s.last_changed ?? '').sort().at(-1) || null;
            const off = plug?.state === 'off';
            if (signs.length === 0 && !off && !away) return []; // nothing known: leaves the car open
            return [[c.id, { on: signs.length > 0, changedAt, away, off }]];
          })
        ),
        ...(() => {
          this.solarForecast = solarPeriods([fcToday?.attributes?.detailedForecast, fcTomorrow?.attributes?.detailedForecast]);
          const peak = forecastPeak([fcToday?.attributes?.detailedForecast, fcTomorrow?.attributes?.detailedForecast], now);
          return { solarPeakW: peak?.w ?? null, solarPeakAt: peak?.at ?? null };
        })()
      };
    } catch (error: any) {
      sessie.lastError = error?.message ?? String(error);
      sessie.lastCheckedAt = now.toISOString();
      await this.save(apiKeyHash, sessie);
      this.deps.log?.(`[LADEN] reading Home Assistant failed: ${sessie.lastError}`);
      throw error;
    }
    sessie.lastReadings = readings;
    sessie.lastCheckedAt = now.toISOString();
    this.trackSensorSoc(sessie, car, readings);
    sessie.lastError = null;
    if (info) {
      this.chargerIds = {
        chargerId: typeof info.attributes?.id === 'string' ? info.attributes.id : null,
        installationId: typeof info.attributes?.installation_id === 'string' ? info.attributes.installation_id : null
      };
    }

    // Charger state unknown: change nothing until it is back
    if (readings.chargerMode === null) {
      sessie.lastReason = 'Status van de lader onbekend; even wachten.';
      await this.save(apiKeyHash, sessie);
      return sessie;
    }

    const connected = CONNECTED_MODES.includes(readings.chargerMode);
    if (connected && !sessie.connected) {
      Object.assign(sessie, {
        connected: true,
        sessionStartedAt: now.toISOString(),
        plannedSlots: [],
        plannedForWh: null,
        solarSamples: [],
        lastAuthorizeAt: null,
        lastSetAt: null,
        pluggedInNotified: false,
        done: false,
        changedByName: null,
        carManual: false,
        carDetected: false,
        socInputAtWh: sessie.socInputPct !== null ? 0 : null,
        chargingSeen: false,
        fullNotified: false,
        actionToken: newActionToken(apiKeyHash),
        pausedByApp: false,
        resumeRequested: false,
        lastResumeAt: null,
        directCurrentA: {},
        cost: { gridWh: 0, solarWh: 0, costEur: 0, unpricedWh: 0 },
        lastEnergyWh: readings.sessionEnergyWh,
        plugInPrices: ((await this.pricesSafely(apiKeyHash)) ?? []).filter((p) => Date.parse(p.end) > now.getTime()),
        socSensor: readings.socPct !== null && car.socEntity ? { pct: readings.socPct, atWh: 0, at: readings.socUpdatedAt ?? null } : null
      });
      // Uit holds for one plug-in only: a car plugged in later should charge again
      if (sessie.mode === 'uit') sessie.mode = 'goedkoop';
      this.deps.log?.(`[LADEN] plugged in (${readings.chargerMode}); car=${sessie.car} mode=${sessie.mode}`);
    } else if (!connected && sessie.connected) {
      await this.archive(apiKeyHash, sessie, now);
      Object.assign(sessie, { lastUnplugAt: now.toISOString(), carManual: false, carDetected: false, readyDate: null, cost: { gridWh: 0, solarWh: 0, costEur: 0, unpricedWh: 0 }, plugInPrices: [], lastEnergyWh: null, connected: false, plannedSlots: [], plannedForWh: null, solarSamples: [], done: false, socInputPct: null, socInputAtWh: null, socSensor: null, actionToken: null, directCurrentA: {} });
      this.deps.log?.('[LADEN] unplugged');
      // Leave the charger usable without the app: full current again
      await this.applyCurrent(apiKeyHash, sessie, settings.maxCurrentA, now);
      sessie.lastReason = null;
      await this.save(apiKeyHash, sessie);
      return sessie;
    }

    if (!sessie.connected) {
      sessie.lastReason = null;
      await this.save(apiKeyHash, sessie);
      return sessie;
    }

    await this.countCost(apiKeyHash, sessie, readings, now);
    const detected = this.detectCar(sessie, readings, now);
    if (detected && detected.id !== sessie.car) {
      this.switchCar(sessie, detected.id);
      this.deps.log?.(`[LADEN] car detected: ${detected.id}`);
      sessie.lastReadings = readings;
      await this.save(apiKeyHash, sessie);
      // Read the new car's own sensors before deciding
      return this.tickNow(apiKeyHash, now);
    }
    if (detected) sessie.carDetected = true;
    const decision = await this.decide(apiKeyHash, sessie, car, readings, now);
    sessie.lastReason = decision?.reason ?? 'Laadsturing staat uit: de lader laadt zoals hij zelf wil.';

    if (decision) {
      const solarHold =
        decision.solar === true &&
        sessie.lastDecisionSolar &&
        !sessie.done &&
        sessie.lastSetAt !== null &&
        now.getTime() - Date.parse(sessie.lastSetAt) < settings.solarUpdateMs;
      if (decision.currentA !== sessie.lastCurrentA && !solarHold) {
        await this.applyCurrent(apiKeyHash, sessie, decision.currentA, now);
        sessie.lastDecisionSolar = decision.solar === true;
      }
      if (decision.currentA > 0 && readings.chargerMode === 'connected_requesting') await this.authorize(sessie, now);
      // A charger in "finished" does not start by itself after a pause or a new choice: press resume
      if (decision.currentA > 0 && readings.chargerMode === 'connected_finished' && (sessie.pausedByApp || sessie.resumeRequested)) {
        await this.resume(sessie, now);
      }
      sessie.resumeRequested = false;
    } else if (sessie.lastCurrentA !== settings.maxCurrentA) {
      await this.applyCurrent(apiKeyHash, sessie, settings.maxCurrentA, now);
    }

    // The plug-in message waits a moment for the car to be recognised
    const waiting = this.detecting(sessie, now) && !sessie.carDetected;
    if (!sessie.pluggedInNotified && !waiting) {
      sessie.pluggedInNotified = true;
      sessie.actionToken ??= newActionToken(apiKeyHash);
      const how = sessie.carDetected ? ' (herkend)' : '';
      await this.notifySafely(
        apiKeyHash,
        `${car.name} aangesloten${how}`,
        `${modeName(sessie.mode, sessie.readyTime)}. ${sessie.lastReason} Kies hieronder of tik om te wijzigen.`,
        undefined,
        { actions: this.actionsFor(sessie), actionToken: sessie.actionToken }
      );
    } else if (sessie.pluggedInNotified && sessie.carDetected && sessie.carCorrected) {
      sessie.carCorrected = false;
      await this.notifySafely(
        apiKeyHash,
        `Het is de ${car.name}`,
        `${car.plugEntity ? `Home Assistant meldt dat de ${car.name} aan de lader hangt.` : `Geen andere auto meldt een laadkabel, dus het is de ${car.name}.`} ${modeName(sessie.mode, sessie.readyTime)}. ${sessie.lastReason ?? ''}`.trim(),
        undefined,
        { actions: this.actionsFor(sessie), actionToken: sessie.actionToken ?? newActionToken(apiKeyHash) }
      );
    }

    await this.chargingMessages(apiKeyHash, sessie, car, readings, now);

    await this.save(apiKeyHash, sessie);
    return sessie;
  }

  /** The current for the session's mode; null = leave the charger alone */
  private async decide(apiKeyHash: string, sessie: LaadSessie, car: CarConfig, readings: LaadReadings, now: Date): Promise<Decision | null> {
    const { settings } = this.deps;
    const setup = { phases: settings.phases, voltage: settings.voltage, maxCurrentA: Math.min(car.maxCurrentA, settings.maxCurrentA) };
    // Uit: the household wants no charging now (unplugging gives the charger full current back)
    if (sessie.mode === 'uit') return { currentA: 0, reason: 'Laden staat uit. Kies een andere modus om weer te laden.' };

    // Very cheap (or negative) power: charge at full power whatever the mode, also past the Kia target
    if (sessie.cheapBelowEur !== null) {
      const price = priceNowEur(await this.pricesSafely(apiKeyHash), now);
      if (price !== null && price <= sessie.cheapBelowEur) {
        sessie.plannedSlots = [];
        return {
          currentA: settings.maxCurrentA,
          reason: `Stroom kost nu ${cents(price)} per kWh, onder je grens van ${cents(sessie.cheapBelowEur)}: laadt op vol vermogen.`
        };
      }
    }

    const socNow = this.soc(sessie, car, readings);
    if (targetReached(car, sessie.kiaTargetPct, socNow)) {
      sessie.done = true;
      return { currentA: 0, reason: `${car.name} is op ${socText(socNow!, sessie.socSensor, readings)}, het doel van ${sessie.kiaTargetPct}% is bereikt.` };
    }

    if (sessie.mode === 'direct') {
      const amps = this.directCurrent(sessie, car);
      if (amps >= settings.maxCurrentA) {
        return { currentA: amps, reason: `Laadt direct op vol vermogen (${Math.min(car.maxCurrentA, settings.maxCurrentA)} A).` };
      }
      const kw = (powerAt(amps, setup) / 1000).toFixed(1).replace('.', ',');
      return { currentA: amps, reason: `Laadt direct met ${amps} A (${kw} kW).` };
    }

    if (sessie.mode === 'zon' && !this.solarAvailable(sessie)) {
      const fallback = await this.decideCheapest(apiKeyHash, sessie, car, readings, now);
      return { currentA: fallback.currentA, reason: `Te weinig zon voorspeld, dus goedkoopst: ${lowerFirst(fallback.reason)}` };
    }

    if (sessie.mode === 'zon') return this.decideSolar(sessie, car, readings, now);

    if (sessie.mode === 'slim') return this.decideSlim(apiKeyHash, sessie, car, readings, now);

    return this.decideCheapest(apiKeyHash, sessie, car, readings, now);
  }

  /** Follow the solar surplus (averaged over a few minutes); pause below the start level */
  private decideSolar(sessie: LaadSessie, car: CarConfig, readings: LaadReadings, now: Date): Decision {
    const { settings } = this.deps;
    const setup = { phases: settings.phases, voltage: settings.voltage, maxCurrentA: Math.min(car.maxCurrentA, settings.maxCurrentA) };
    const available = availableForCar(readings.gridExportW, readings.gridImportW, readings.chargePowerW);
    if (available !== null) sessie.solarSamples.push({ at: now.toISOString(), w: available });
    sessie.solarSamples = sessie.solarSamples.filter((s) => now.getTime() - Date.parse(s.at) <= SOLAR_WINDOW_MS);
    if (sessie.solarSamples.length === 0) return { currentA: 0, reason: 'Geen gegevens van de P1-meter; laden gepauzeerd.', solar: true };
    const average = sessie.solarSamples.reduce((sum, s) => sum + s.w, 0) / sessie.solarSamples.length;
    const currentA = solarCurrent(average, car.minCurrentA, settings.solarStartW, setup);
    const surplus = `${(average / 1000).toFixed(1).replace('.', ',')} kW over`;
    if (currentA === 0) return { currentA, reason: `Wacht op zon: ${surplus}, nodig is ${(settings.solarStartW / 1000).toFixed(1).replace('.', ',')} kW.`, solar: true };
    const fromGrid = powerAt(currentA, setup) > average;
    return { currentA, reason: `Laadt op zon met ${currentA} A (${surplus}${fromGrid ? ', het net vult aan' : ''}).`, solar: true, surplusW: average };
  }

  /** Solar energy (Wh) the car can expect before the ready time */
  private solarBefore(sessie: LaadSessie, car: CarConfig, now: Date): number {
    const { settings } = this.deps;
    return expectedSolarWh(this.solarForecast, now, deadlineFor(sessie.readyTime, sessie.readyDate, now), {
      factor: settings.solarForecastFactor,
      baseLoadW: settings.houseBaseLoadW,
      startW: settings.solarStartW,
      maxW: powerAt(Math.min(car.maxCurrentA, settings.maxCurrentA), settings)
    });
  }

  /** Slim: take what the sun is expected to give before the ready time; plan only the rest in the cheapest quarters */
  private async decideSlim(apiKeyHash: string, sessie: LaadSessie, car: CarConfig, readings: LaadReadings, now: Date): Promise<Decision> {
    const { settings } = this.deps;
    const neededWh = energyNeededWh(car, sessie.kiaTargetPct, this.soc(sessie, car, readings), readings.sessionEnergyWh ?? 0, settings.efficiency);
    if (neededWh <= 0) return { currentA: 0, reason: `${car.name} heeft niets meer nodig.` };
    const solarWh = this.solarBefore(sessie, car, now);
    const gridWh = Math.max(0, neededWh - solarWh);
    const until = deadlineText(deadlineFor(sessie.readyTime, sessie.readyDate, now), now);
    const solarText = solarWh > 0 ? `${kwhText(solarWh)} zon verwacht ${until}` : `geen bruikbare zon ${until}`;

    const cheap = gridWh > 0 ? await this.decideCheapest(apiKeyHash, sessie, car, readings, now, gridWh) : null;
    if (!cheap) sessie.plannedSlots = [];
    if (cheap && cheap.currentA > 0) return { currentA: cheap.currentA, reason: `Slim: ${lowerFirst(cheap.reason)} (${solarText}).` };

    const sun = this.decideSolar(sessie, car, readings, now);
    // Weak sun means a lot from the grid at the day price: only charge when a kWh now is cheaper than at night
    if (sun.currentA > 0) {
      const compare = await this.nightPriceEur(apiKeyHash, sessie, car, neededWh, now);
      if (compare) {
        const nowEur = chargeCostNowEur(powerAt(sun.currentA, settings), sun.surplusW ?? 0, compare.priceNowEur, settings);
        if (nowEur > compare.nightEur) {
          return {
            currentA: 0,
            solar: true,
            reason: `Slim: te weinig zon. Een kWh kost nu ${cents(nowEur)}, in de goedkoopste kwartieren ${until} ${cents(compare.nightEur)}; wacht.`
          };
        }
      }
    }
    const rest = cheap ? ` De rest (${kwhText(gridWh)}) ${lowerFirst(cheap.reason.replace(/\.$/, ''))}.` : ' Dat is genoeg, dus geen stroom van het net gepland.';
    if (sun.currentA > 0) return { ...sun, reason: `Slim: ${lowerFirst(sun.reason)}${rest}` };
    return { ...sun, reason: `Slim: ${solarText}.${rest}` };
  }

  /** Still within the time after plug-in in which the car may be recognised */
  private detecting(sessie: LaadSessie, now: Date): boolean {
    const { settings } = this.deps;
    if (!settings.autoDetectCar || sessie.carManual || !sessie.sessionStartedAt) return false;
    return now.getTime() - Date.parse(sessie.sessionStartedAt) < settings.carDetectWaitMs;
  }

  /**
   * Which car is at the charger: one whose plug sensor is on (and changed after the last unplug, so an old report
   * does not count); after the wait, the car without a plug sensor. null = no (new) answer.
   */
  private detectCar(sessie: LaadSessie, readings: LaadReadings, now: Date): CarConfig | null {
    const { settings } = this.deps;
    if (!settings.autoDetectCar || sessie.carManual || !sessie.connected || !sessie.sessionStartedAt) return null;
    const sinceStart = now.getTime() - Date.parse(sessie.sessionStartedAt);
    if (sinceStart > settings.carDetectCorrectMs) return null;
    const unplug = sessie.lastUnplugAt ? Date.parse(sessie.lastUnplugAt) : 0;
    const plugged = settings.cars.find((c) => {
      const p = readings.carPlugs?.[c.id];
      return p?.on && !p.away && (!p.changedAt || Date.parse(p.changedAt) > unplug);
    });
    if (plugged) {
      if (plugged.id !== sessie.car && sessie.pluggedInNotified) sessie.carCorrected = true;
      return plugged;
    }
    if (sinceStart < settings.carDetectWaitMs || sessie.carDetected) return null;
    // No sign of a car with a sensor after the wait: in doubt it is the car without one (a late report still corrects it)
    const others = settings.cars.filter((c) => !c.plugEntity);
    if (others.length !== 1) return null;
    if (others[0].id !== sessie.car && sessie.pluggedInNotified) sessie.carCorrected = true;
    return others[0];
  }

  private switchCar(sessie: LaadSessie, id: CarId) {
    sessie.car = id;
    sessie.carDetected = true;
    sessie.socSensor = null;
    sessie.directCurrentA = {};
    sessie.plannedSlots = [];
    sessie.plannedForWh = null;
    sessie.done = false;
    sessie.lastSetAt = null;
    sessie.resumeRequested = sessie.mode !== 'uit';
  }

  /** Price now, and the dearest quarter the whole need would take if charged from the grid in the cheapest quarters */
  private async nightPriceEur(apiKeyHash: string, sessie: LaadSessie, car: CarConfig, neededWh: number, now: Date) {
    const { settings } = this.deps;
    const prices = await this.pricesSafely(apiKeyHash);
    const priceNow = priceNowEur(prices, now);
    if (!prices || priceNow === null) return null;
    const deadline = deadlineFor(sessie.readyTime, sessie.readyDate, now);
    const planWh = planningEnergyWh(car, sessie.kiaTargetPct, neededWh, settings.efficiency, settings.taperFromPct, settings.taperFactor);
    const slots = pickCheapestSlots(prices, now, deadline, planWh, powerAt(Math.min(car.maxCurrentA, settings.maxCurrentA), settings));
    if (slots.length === 0) return null;
    return { priceNowEur: priceNow, nightEur: Math.max(...slots.map((s) => s.price)) / 10_000_000 };
  }

  /** Add the energy since the last tick to this plug-in: the part the sun covered is free, the rest at this quarter's price */
  private async countCost(apiKeyHash: string, sessie: LaadSessie, readings: LaadReadings, now: Date) {
    const energy = readings.sessionEnergyWh;
    if (energy === null) return;
    const last = sessie.lastEnergyWh ?? energy;
    // The charger starts its count again for a new session
    const delta = energy >= last ? energy - last : energy;
    sessie.lastEnergyWh = energy;
    if (delta <= 0) return;
    const power = readings.chargePowerW ?? 0;
    const surplus = availableForCar(readings.gridExportW, readings.gridImportW, power) ?? 0;
    const solarShare = power > 0 ? Math.min(1, Math.max(0, surplus) / power) : 0;
    const solarWh = delta * solarShare;
    const gridWh = delta - solarWh;
    sessie.cost.solarWh += solarWh;
    sessie.cost.gridWh += gridWh;
    const price = priceNowEur(await this.pricesSafely(apiKeyHash), now);
    if (price === null) sessie.cost.unpricedWh += gridWh;
    // The sun is not free: fed back it would have earned the price minus the energy tax
    else sessie.cost.costEur += (gridWh / 1000) * price + (solarWh / 1000) * Math.max(0, feedInEur(price, this.deps.settings));
  }

  private sessionCost(sessie: LaadSessie): NonNullable<LaadView['sessionCost']> {
    const { cost } = sessie;
    const totalWh = cost.gridWh + cost.solarWh;
    const known = totalWh - cost.unpricedWh;
    // Grid energy without a price counts at the average of the priced part
    const costEur = known > 0 && cost.unpricedWh > 0 ? cost.costEur * (1 + cost.unpricedWh / Math.max(1, cost.gridWh - cost.unpricedWh)) : cost.costEur;
    const start = sessie.sessionStartedAt ? new Date(sessie.sessionStartedAt) : new Date();
    const direct = directCostEur(sessie.plugInPrices, start, totalWh, powerAt(this.deps.settings.maxCurrentA, this.deps.settings));
    const rounded = Math.round(costEur * 100) / 100;
    return {
      kwh: Math.round(totalWh / 100) / 10,
      solarKwh: Math.round(cost.solarWh / 100) / 10,
      costEur: rounded,
      directCostEur: direct,
      savedEur: direct === null ? null : Math.round((direct - rounded) * 100) / 100
    };
  }

  /** Keep a finished plug-in for the cost overview (at most HISTORY_MAX) */
  private async archive(apiKeyHash: string, sessie: LaadSessie, now: Date) {
    const cost = this.sessionCost(sessie);
    if (cost.kwh < 0.1 || !sessie.sessionStartedAt) return;
    const items = await this.history(apiKeyHash);
    items.unshift({
      car: sessie.car,
      start: sessie.sessionStartedAt,
      end: now.toISOString(),
      kwh: cost.kwh,
      solarKwh: cost.solarKwh,
      costEur: cost.costEur,
      directCostEur: cost.directCostEur
    });
    await this.deps.store.upsertEntity(
      'ChargerStatus',
      { partitionKey: apiKeyHash, rowKey: LAAD_HISTORIE_ROW_KEY, json: JSON.stringify(items.slice(0, HISTORY_MAX)) },
      'Replace'
    );
    const t = (await this.totals(apiKeyHash)) ?? { since: sessie.sessionStartedAt, sessions: 0, kwh: 0, solarKwh: 0, costEur: 0, savedEur: 0 };
    const round = (n: number, d: number) => Math.round(n * d) / d;
    const next: LaadTeller = {
      since: t.since,
      sessions: t.sessions + 1,
      kwh: round(t.kwh + cost.kwh, 10),
      solarKwh: round(t.solarKwh + cost.solarKwh, 10),
      costEur: round(t.costEur + cost.costEur, 100),
      savedEur: round(t.savedEur + (cost.savedEur ?? 0), 100)
    };
    await this.deps.store.upsertEntity('ChargerStatus', { partitionKey: apiKeyHash, rowKey: LAAD_TELLER_ROW_KEY, json: JSON.stringify(next) }, 'Replace');
  }

  private async totals(apiKeyHash: string): Promise<LaadTeller | null> {
    const row = await this.deps.store.getEntity<LaadSessieRow>('ChargerStatus', apiKeyHash, LAAD_TELLER_ROW_KEY);
    try {
      return row?.json ? (JSON.parse(row.json) as LaadTeller) : null;
    } catch {
      return null;
    }
  }

  private async history(apiKeyHash: string): Promise<LaadHistorieItem[]> {
    const row = await this.deps.store.getEntity<LaadSessieRow>('ChargerStatus', apiKeyHash, LAAD_HISTORIE_ROW_KEY);
    try {
      const items = row?.json ? JSON.parse(row.json) : [];
      return Array.isArray(items) ? items : [];
    } catch {
      return [];
    }
  }

  private async pricesSafely(apiKeyHash: string): Promise<PriceSlot[] | null> {
    try {
      return await this.deps.getPrices(apiKeyHash);
    } catch (error: any) {
      this.deps.log?.(`[LADEN] prices failed: ${error?.message ?? error}`);
      return null;
    }
  }

  private async decideCheapest(apiKeyHash: string, sessie: LaadSessie, car: CarConfig, readings: LaadReadings, now: Date, neededOverrideWh?: number): Promise<Decision> {
    const { settings } = this.deps;
    const carMaxA = Math.min(car.maxCurrentA, settings.maxCurrentA);
    const setup = { phases: settings.phases, voltage: settings.voltage };
    const deadline = deadlineFor(sessie.readyTime, sessie.readyDate, now);
    const until = deadlineText(deadline, now);
    const neededWh =
      neededOverrideWh ?? energyNeededWh(car, sessie.kiaTargetPct, this.soc(sessie, car, readings), readings.sessionEnergyWh ?? 0, settings.efficiency);
    if (neededWh <= 0) return { currentA: 0, reason: `${car.name} heeft niets meer nodig.` };
    const prices = await this.pricesSafely(apiKeyHash);
    if (!prices || prices.length === 0) {
      sessie.plannedSlots = [];
      return { currentA: settings.maxCurrentA, reason: 'Geen stroomprijzen beschikbaar (Zonneplan gekoppeld?), dus laadt direct.' };
    }
    // The last part charges slower: plan more time for it
    const planWh = planningEnergyWh(car, sessie.kiaTargetPct, neededWh, settings.efficiency, settings.taperFromPct, settings.taperFactor);
    const kwh = `${(neededWh / 1000).toFixed(1).replace('.', ',')} kWh`;
    // Ready on a later day: the prices of the days after the known ones can still carry part of it
    const knownWh = sessie.readyDate ? energyForKnownPrices(planWh, prices, now, deadline, powerAt(carMaxA, setup), UNKNOWN_PRICE_SHARE) : planWh;
    if (knownWh <= 0) {
      sessie.plannedSlots = [];
      sessie.plannedForWh = neededWh;
      return { currentA: 0, reason: `Wacht op de prijzen van de komende dagen (rond 13:00 bekend); genoeg tijd ${until} (nog ${kwh}).` };
    }
    const slots = pickCheapestSlots(prices, now, deadline, knownWh, powerAt(carMaxA, setup));
    sessie.plannedSlots = slots;
    sessie.plannedForWh = neededWh;
    if (slots.length === 0) return { currentA: settings.maxCurrentA, reason: `Geen prijzen ${until}, dus laadt direct.` };
    if (inSlots(slots, now)) return { currentA: settings.maxCurrentA, reason: `Laadt nu: goedkoopste kwartieren ${until} (nog ${kwh}).` };
    const next = slots.find((s) => Date.parse(s.start) > now.getTime());
    return {
      currentA: 0,
      reason: next ? `Wacht tot ${clock(next.start)}: goedkoopste kwartieren ${until} (nog ${kwh}).` : `Klaar met de geplande kwartieren ${until}.`
    };
  }

  /** A choice button on a push message: the token proves it came from this session's message */
  chooseByAction(token: unknown, mode: unknown, now = new Date()): Promise<LaadSessie> {
    if (typeof token !== 'string' || !token.includes('.')) return Promise.reject(new LaadChoiceError('Ongeldige knop.'));
    const apiKeyHash = token.slice(0, token.lastIndexOf('.'));
    return this.load(apiKeyHash).then((sessie) => {
      if (!sessie.connected || !sessie.actionToken || !sameSecret(sessie.actionToken, token)) {
        throw new LaadChoiceError('Deze melding is verlopen. Open de app om te kiezen.');
      }
      return this.choose(apiKeyHash, { mode, deviceName: 'melding', silent: true }, now);
    });
  }

  /** "Laden gestart" once per plug-in (not in quiet hours), and "vol" when the car stops by itself */
  private async chargingMessages(apiKeyHash: string, sessie: LaadSessie, car: CarConfig, readings: LaadReadings, now: Date) {
    const charging = readings.chargerMode === 'connected_charging' || (readings.chargePowerW ?? 0) > CHARGING_W;
    if (charging && !sessie.chargingSeen) {
      sessie.chargingSeen = true;
      if (!this.quietHours(now)) {
        const kw = ((readings.chargePowerW ?? 0) / 1000).toFixed(1).replace('.', ',');
        await this.notifySafely(apiKeyHash, `${car.name} laadt`, `Laden gestart${readings.chargePowerW ? ` met ${kw} kW` : ''}. ${sessie.lastReason ?? ''}`.trim());
      }
    }
    // The charger reports "finished" while the app allowed current: the car stopped by itself, so it is full
    const carStopped = readings.chargerMode === 'connected_finished' && sessie.chargingSeen && (sessie.lastCurrentA ?? 0) > 0;
    const full = sessie.done || carStopped;
    if (full && !sessie.fullNotified) {
      sessie.fullNotified = true;
      const kwh = readings.sessionEnergyWh ? ` ${(readings.sessionEnergyWh / 1000).toFixed(1).replace('.', ',')} kWh geladen.` : '';
      const socNow = this.soc(sessie, car, readings);
      // A car that stopped by itself is full; an estimate would only confuse
      const soc = socNow !== null && !(carStopped && !car.socEntity) ? ` Accu op ${socText(socNow, sessie.socSensor, readings)}.` : '';
      const what = sessie.done && !car.alwaysFull ? `Doel van ${sessie.kiaTargetPct}% bereikt` : 'De auto is vol';
      await this.notifySafely(apiKeyHash, `${car.name} is klaar`, `Laden gestopt. ${what}.${soc}${kwh}`);
    }
  }

  private quietHours(now: Date): boolean {
    const { quietFromHour: from, quietUntilHour: until } = this.deps.settings;
    if (from === until) return false;
    const hour = DateTime.fromJSDate(now, { zone: ZONE }).hour;
    return from < until ? hour >= from && hour < until : hour >= from || hour < until;
  }

  /** Buttons for the modes other than the current one; direct first, the solar mode only with enough sun */
  private actionsFor(sessie: LaadSessie): LaadPushExtra['actions'] {
    const titles: Record<LaadModus, string> = { slim: 'Slim', direct: 'Direct laden', goedkoop: 'Goedkoopst', zon: 'Op zon', uit: 'Uit' };
    const modes: LaadModus[] = ['direct', 'slim', 'goedkoop', ...(this.solarAvailable(sessie) ? (['zon'] as LaadModus[]) : [])];
    return modes.filter((m) => m !== sessie.mode).map((m) => ({ action: m, title: titles[m] }));
  }

  private async applyCurrent(apiKeyHash: string, sessie: LaadSessie, currentA: number, now: Date) {
    const installationId = this.chargerIds?.installationId;
    if (!installationId) {
      sessie.lastError = 'Installatie-ID van de Zaptec onbekend (attribuut installation_id ontbreekt).';
      return;
    }
    try {
      if (this.deps.dryRun) this.deps.log?.(`[LADEN] dry run: would set ${currentA} A`);
      else await this.deps.ha.callService('zaptec', 'limit_current', { installation_id: installationId, available_current: currentA });
      this.deps.log?.(`[LADEN] current ${sessie.lastCurrentA ?? '-'} → ${currentA} A`);
      sessie.lastCurrentA = currentA;
      sessie.lastSetAt = now.toISOString();
      if (currentA === 0 && sessie.connected) sessie.pausedByApp = true;
    } catch (error: any) {
      sessie.lastError = `Stroom instellen mislukt: ${error?.message ?? error}`;
      this.deps.log?.(`[LADEN] ${sessie.lastError}`);
    }
  }

  /** A charger that requires authorisation waits in connected_requesting until someone authorises the session */
  private async authorize(sessie: LaadSessie, now: Date) {
    const chargerId = this.chargerIds?.chargerId;
    if (!chargerId) return;
    if (sessie.lastAuthorizeAt && now.getTime() - Date.parse(sessie.lastAuthorizeAt) < AUTHORIZE_RETRY_MS) return;
    sessie.lastAuthorizeAt = now.toISOString();
    if (this.deps.dryRun) {
      this.deps.log?.('[LADEN] dry run: would authorise the session');
      return;
    }
    try {
      await this.deps.ha.callService('zaptec', 'authorize_charging', { charger_id: chargerId });
      this.deps.log?.('[LADEN] authorised the session');
    } catch (error: any) {
      this.deps.log?.(`[LADEN] authorising failed: ${error?.message ?? error}`);
    }
  }

  /** Press the charger's resume button, at most every 10 minutes */
  private async resume(sessie: LaadSessie, now: Date) {
    if (sessie.lastResumeAt && now.getTime() - Date.parse(sessie.lastResumeAt) < AUTHORIZE_RETRY_MS) return;
    sessie.lastResumeAt = now.toISOString();
    if (this.deps.dryRun) {
      this.deps.log?.('[LADEN] dry run: would resume charging');
      return;
    }
    try {
      await this.deps.ha.callService('button', 'press', { entity_id: this.deps.settings.entities.resumeButton });
      this.deps.log?.('[LADEN] pressed resume charging');
    } catch (error: any) {
      this.deps.log?.(`[LADEN] resume failed: ${error?.message ?? error}`);
    }
  }

  /** Prices from now for 24 hours; never fails the view */
  private async comingPrices(apiKeyHash: string, now: Date) {
    try {
      const prices = (await this.deps.getPrices(apiKeyHash)) ?? [];
      return prices
        .filter((p) => Date.parse(p.end) > now.getTime() && Date.parse(p.start) < now.getTime() + DAY_MS)
        .map((p) => ({ start: p.start, end: p.end, eurPerKwh: Math.round(p.price / 1000) / 10_000 }));
    } catch {
      return [];
    }
  }

  /** State of charge now: the last value the car reported (or the household entered) plus what was charged since */
  private soc(sessie: LaadSessie, car: CarConfig, readings: LaadReadings): number | null {
    const anchor = car.socEntity
      ? sessie.socSensor ?? (readings.socPct !== null ? { pct: readings.socPct, atWh: readings.sessionEnergyWh ?? 0 } : null)
      : sessie.socInputPct !== null
        ? { pct: sessie.socInputPct, atWh: sessie.socInputAtWh ?? 0 }
        : car.defaultSocPct !== undefined && sessie.connected
          ? { pct: car.defaultSocPct, atWh: 0 }
          : null;
    return estimatedSoc(car, anchor, readings.sessionEnergyWh ?? 0, this.deps.settings.efficiency);
  }

  /** The car's own figure comes in late (Kia cloud): restart the estimate from it whenever a new report arrives */
  private trackSensorSoc(sessie: LaadSessie, car: CarConfig, readings: LaadReadings) {
    if (!car.socEntity || readings.socPct === null) return;
    const at = readings.socUpdatedAt ?? null;
    const known = sessie.socSensor;
    if (known && known.pct === readings.socPct && known.at === at) return;
    sessie.socSensor = { pct: readings.socPct, atWh: readings.sessionEnergyWh ?? 0, at };
  }

  private solarAvailable(sessie: LaadSessie): boolean {
    const r = sessie.lastReadings;
    return solarWorthIt(r?.solarPeakW, this.deps.settings.solarMinPeakW);
  }

  /** Direct-mode current for a car: the household's choice, kept between the car's minimum and the charger's maximum */
  private directCurrent(sessie: LaadSessie, car: CarConfig): number {
    const max = this.deps.settings.maxCurrentA;
    const chosen = sessie.directCurrentA?.[car.id];
    return typeof chosen === 'number' ? Math.min(max, Math.max(car.minCurrentA, chosen)) : max;
  }

  private car(id: CarId): CarConfig {
    return this.deps.settings.cars.find((c) => c.id === id) ?? this.deps.settings.cars[0];
  }

  private async load(apiKeyHash: string): Promise<LaadSessie> {
    const row = await this.deps.store.getEntity<LaadSessieRow>('ChargerStatus', apiKeyHash, LAAD_SESSIE_ROW_KEY);
    return fromLaadSessieRow(row, { readyTime: this.deps.settings.defaultReadyTime, kiaTargetPct: this.deps.settings.defaultKiaTargetPct });
  }

  private async save(apiKeyHash: string, sessie: LaadSessie) {
    await this.deps.store.upsertEntity('ChargerStatus', toLaadSessieRow(apiKeyHash, sessie), 'Replace');
  }

  private async notifySafely(apiKeyHash: string, title: string, body: string, excludeDeviceId?: string, extra?: LaadPushExtra) {
    try {
      await this.deps.notify(apiKeyHash, title, body, excludeDeviceId, extra);
    } catch (error: any) {
      this.deps.log?.(`[LADEN] notify failed: ${error?.message ?? error}`);
    }
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => undefined);
    return run;
  }
}

/** Metres between two HA states' latitude/longitude attributes; null when either has none */
function distanceM(a?: Record<string, any>, b?: Record<string, any>): number | null {
  const lat1 = Number(a?.latitude), lon1 = Number(a?.longitude), lat2 = Number(b?.latitude), lon2 = Number(b?.longitude);
  if (![lat1, lon1, lat2, lon2].every(Number.isFinite) || a?.latitude === undefined || b?.latitude === undefined) return null;
  const rad = Math.PI / 180;
  const x = (lon2 - lon1) * rad * Math.cos(((lat1 + lat2) / 2) * rad);
  const y = (lat2 - lat1) * rad;
  return Math.sqrt(x * x + y * y) * 6_371_000;
}

function newActionToken(apiKeyHash: string): string {
  return `${apiKeyHash}.${randomBytes(16).toString('hex')}`;
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** "57%" from the car, or "≈ 63%" when charged energy was added to its last report */
function socText(socPct: number, sensor: { pct: number } | null, readings: LaadReadings): string {
  const rounded = Math.round(socPct);
  return sensor && readings.socPct !== null && socPct === sensor.pct ? `${rounded}%` : `≈ ${rounded}%`;
}

function cents(eur: number): string {
  return `${String(Math.round(eur * 1000) / 10).replace('.', ',')} ct`;
}

function kwhText(wh: number): string {
  return `${(wh / 1000).toFixed(1).replace('.', ',')} kWh`;
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

function clock(iso: string): string {
  return DateTime.fromISO(iso, { zone: ZONE }).toFormat('HH:mm');
}

export function modeName(mode: LaadModus, readyTime: string): string {
  switch (mode) {
    case 'slim':
      return `Slim: zon en goedkoopst vóór ${readyTime}`;
    case 'zon':
      return 'Rustig laden op zon';
    case 'goedkoop':
      return `Goedkoopst vóór ${readyTime}`;
    case 'direct':
      return 'Direct laden';
    case 'uit':
      return 'Laden uit';
  }
}
