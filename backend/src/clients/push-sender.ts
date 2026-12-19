import webpush from 'web-push';
import { LocalDateTime, formatDutch } from '../planning/local-time';
import { ChargeAmount } from '../planning/charge-amount';
import { DeviceToken } from '../models/device-token';

/**
 * Push message body (spec 004 contracts/backend-api.md "Push message"): the same notification + data
 * the FCM payload carried (spec 002 contracts/fcm-payload.json), now sent as an encrypted Web Push message
 * and shown by the service worker (frontend/src/sw/sw.ts).
 */
export interface PushNotificationPayload {
  notification: {
    title: string;
    body: string;
  };
  data: {
    event: string;
    timestamp: string;
    householdId: string;
    notificationId: string;
    deepLink: string;
    targetLocalDateTime?: string;
    targetSource?: string;
    changedByName?: string;
    /** Choice buttons (laadsturing); the service worker posts the chosen one with the token */
    actions?: { action: string; title: string }[];
    actionToken?: string;
  };
}

export interface PushSendResult {
  successCount: number;
  failureCount: number;
  /** Devices whose subscription the push service no longer knows (404/410): remove them (FR-019) */
  gone: string[];
}

/** Sends Web Push messages with the instance's VAPID keys (configured by config/vapid.ts at start-up) */
export class PushSender {
  /** Send one payload to every device in parallel; one failing device never stops the others */
  async sendToMultipleDevices(devices: DeviceToken[], payload: PushNotificationPayload): Promise<PushSendResult> {
    const body = JSON.stringify(payload);
    const outcomes = await Promise.allSettled(
      devices.map((device) =>
        webpush.sendNotification(
          { endpoint: device.pushEndpoint, keys: { p256dh: device.pushP256dh, auth: device.pushAuth } },
          body,
          { TTL: 3600, urgency: 'high' }
        )
      )
    );

    const gone: string[] = [];
    let successCount = 0;
    outcomes.forEach((outcome, index) => {
      if (outcome.status === 'fulfilled') {
        successCount++;
        return;
      }
      const statusCode = (outcome.reason as { statusCode?: number })?.statusCode;
      if (statusCode === 404 || statusCode === 410) gone.push(devices[index].deviceId);
      else console.warn(`[push] send to device ${devices[index].deviceId} failed (${statusCode ?? 'no status'})`);
    });

    const failureCount = devices.length - successCount;
    console.log(`[push] sent ${successCount}/${devices.length}${gone.length ? `, ${gone.length} subscription(s) gone` : ''}`);
    return { successCount, failureCount, gone };
  }

  /** Payload with a free text, for the laadsturing; opens the home screen */
  static createTextPayload(
    householdId: string,
    event: string,
    title: string,
    body: string,
    extra?: { actions: { action: string; title: string }[]; actionToken: string }
  ): PushNotificationPayload {
    const data: PushNotificationPayload['data'] = { event, timestamp: new Date().toISOString(), householdId, notificationId: `${event}-${Date.now()}`, deepLink: '/' };
    if (extra && extra.actions.length > 0) {
      data.actions = extra.actions;
      data.actionToken = extra.actionToken;
    }
    return { notification: { title, body }, data };
  }

  /** Payload for a charge-plan outcome (spec 002 contracts/fcm-payload.json, spec 002 US4) */
  static createPlanPayload(householdId: string, event: PlanNotificationEvent, details: PlanNotificationDetails = {}): PushNotificationPayload {
    const { title, body } = planNotificationText(event, details);
    const data: PushNotificationPayload['data'] = {
      event,
      timestamp: new Date().toISOString(),
      householdId,
      notificationId: `${event}-${Date.now()}`,
      // Plan events open the home screen, which shows the plan and its actions (spec 003); an expired link opens its fix
      deepLink: event === 'link_expired' ? '/zonneplan' : '/'
    };
    if (details.targetLocalDateTime) data.targetLocalDateTime = details.targetLocalDateTime;
    if (details.targetSource) data.targetSource = details.targetSource;
    if (details.changedByName) data.changedByName = details.changedByName;
    return { notification: { title, body }, data };
  }
}

export type PlanNotificationEvent =
  | 'plan_set'
  | 'plan_changed'
  | 'plan_removed'
  | 'no_target'
  | 'plan_failed'
  | 'plan_recovered'
  | 'plan_adopted'
  | 'link_expired';

export interface PlanNotificationDetails {
  targetLocalDateTime?: LocalDateTime;
  targetSource?: 'schedule' | 'one-off';
  changedByName?: string;
  /** Words "no plan" differently when automatic planning is switched off */
  autoPlanningEnabled?: boolean;
  /** The amount chosen, never the remainder sent to Zonneplan; full when not given (spec 009 FR-021) */
  amount?: ChargeAmount;
}

/** "6 kWh" or "7,3 kWh": Dutch notation with at most one decimal */
function formatKwhDutch(wh: number): string {
  return `${String(Math.round(wh / 100) / 10).replace('.', ',')} kWh`;
}

/** Dutch title/body per plan event (examples in spec 002 contracts/fcm-payload.json) */
export function planNotificationText(event: PlanNotificationEvent, details: PlanNotificationDetails): { title: string; body: string } {
  const when = details.targetLocalDateTime ? formatDutch(details.targetLocalDateTime, new Date()) : '';
  const by = details.changedByName ? ` (door ${details.changedByName})` : '';
  const planningOff = details.autoPlanningEnabled === false;
  const full = details.amount === undefined || details.amount === 'full';
  const amount = full ? 'tot vol' : formatKwhDutch(details.amount as number);
  // "Auto laadt 6 kWh bij vóór …", but "Auto laadt tot vol vóór …"
  const carCharges = full ? 'Auto laadt tot vol' : `Auto laadt ${amount} bij`;
  switch (event) {
    case 'plan_set':
      return { title: 'Laadplan ingesteld', body: `${carCharges} vóór ${when}${by}` };
    case 'plan_changed':
      return { title: 'Laadplan aangepast', body: `Nu ${amount} bijladen vóór ${when}${by}` };
    case 'plan_removed': {
      const why =
        details.amount === 0 ? 'Niets bijladen: geen laadplan voor deze laadsessie' : planningOff ? 'Automatisch laadplan staat uit' : 'Geen moment meer in de komende 7 dagen';
      return { title: 'Laadplan verwijderd', body: `${why}. Zonneplan beslist zelf.${by}` };
    }
    case 'no_target':
      return {
        title: 'Geen laadplan',
        body: planningOff
          ? 'Auto aangesloten, maar automatisch laadplan staat uit. Zonneplan beslist zelf.'
          : 'Auto aangesloten, maar geen moment in de komende 7 dagen. Zonneplan beslist zelf.'
      };
    case 'plan_failed':
      return { title: 'Laadplan instellen mislukt', body: 'We proberen het elke 5 minuten opnieuw zolang de auto is aangesloten.' };
    case 'plan_recovered':
      return { title: 'Laadplan alsnog ingesteld', body: `${carCharges} vóór ${when}` };
    case 'plan_adopted':
      return { title: 'Laadplan uit Zonneplan-app', body: `${full ? 'Tot vol' : amount} bijladen vóór ${when} (ingesteld in de Zonneplan-app)` };
    case 'link_expired':
      return { title: 'Zonneplan-koppeling verlopen', body: 'Log opnieuw in via de app, anders wordt er geen laadplan ingesteld.' };
  }
}
