import { randomUUID } from 'node:crypto';
import { EntityStore } from '../clients/entity-store';
import { ZonneplanClient, ZonneplanError, ChargePointRef, VehicleRef } from '../clients/zonneplan-client';
import {
  ZonneplanLink,
  ZonneplanLinkRow,
  PendingLoginRow,
  ZONNEPLAN_LINK_ROW_KEY,
  PENDING_LOGIN_ROW_PREFIX,
  toLinkRow,
  fromLinkRow
} from '../models/zonneplan-link';
import { PlugSession } from '../models/plug-session';

const TABLE = 'HouseholdSchedules';
const LOGIN_TTL_MS = 15 * 60 * 1000;
/** Refresh the access token this long before it expires */
const REFRESH_MARGIN_MS = 2 * 60 * 1000;

export type LinkErrorCode = 'LOGIN_EXPIRED' | 'NOT_LINKED' | 'INVALID_SETTING';

/** Errors of the link flow itself (not Zonneplan's) */
export class LinkError extends Error {
  constructor(public readonly code: LinkErrorCode, message: string) {
    super(message);
    this.name = 'LinkError';
  }
}

/** What the app may see of the link — never tokens (contracts/backend-api.md ZonneplanLinkView) */
export interface ZonneplanLinkView {
  status: 'not_linked' | 'linked' | 'expired';
  email: string | null;
  chargePoints: { chargePointUuid: string; label: string }[];
  selectedChargePointUuid: string | null;
  vehicles: VehicleRef[];
  selectedVehicleUuid: string | null;
  carConnected: boolean | null;
  lastCheckedAt: string | null;
}

/**
 * Household ↔ Zonneplan login: OTP login, token refresh (rotating refresh token, ETag-guarded,
 * research §2), charger/vehicle choice and unlink.
 */
export class ZonneplanLinkService {
  /** Called once when the link turns expired (US4 wires the push notification) */
  onExpired?: (apiKeyHash: string) => Promise<void>;

  constructor(
    private tableClient: EntityStore,
    private zonneplan: ZonneplanClient
  ) {}

  /** Start the OTP login: Zonneplan emails a code; we keep the PKCE verifier server-side */
  async startLogin(apiKeyHash: string, email: string, now = new Date()): Promise<{ loginId: string; expiresAt: string }> {
    const { authSession, codeVerifier } = await this.zonneplan.requestOtp(email);
    const loginId = randomUUID();
    const row: PendingLoginRow = {
      partitionKey: apiKeyHash,
      rowKey: PENDING_LOGIN_ROW_PREFIX + loginId,
      email,
      authSession,
      codeVerifier,
      createdAt: now.toISOString()
    };
    await this.tableClient.upsertEntity(TABLE, row, 'Replace');
    return { loginId, expiresAt: new Date(now.getTime() + LOGIN_TTL_MS).toISOString() };
  }

  /** Finish the OTP login: exchange the code, discover chargers/vehicles, store the link */
  async completeLogin(apiKeyHash: string, loginId: string, code: string, deviceId: string, now = new Date()): Promise<ZonneplanLink> {
    const pending = await this.tableClient.getEntity<PendingLoginRow>(TABLE, apiKeyHash, PENDING_LOGIN_ROW_PREFIX + loginId);
    if (!pending || now.getTime() - new Date(pending.createdAt).getTime() > LOGIN_TTL_MS) {
      throw new LinkError('LOGIN_EXPIRED', 'Login attempt unknown or expired');
    }

    const tokens = await this.zonneplan.submitOtp(pending.authSession, code, pending.codeVerifier);
    const chargePoints = await this.zonneplan.listChargePoints(tokens.accessToken);
    const vehicles = await this.discoverVehicles(tokens.accessToken, chargePoints);
    const previous = await this.getLink(apiKeyHash);

    const chargePoint = pickSelection(chargePoints, (c) => c.chargePointUuid, previous?.chargePointUuid ?? null);
    const vehicle = pickSelection(vehicles, (v) => v.vehicleUuid, previous?.vehicleUuid ?? null);
    const priceConnectionUuid = chargePoint?.connectionUuid ?? (await this.discoverPriceConnection(tokens.accessToken));

    const link: ZonneplanLink = {
      status: 'linked',
      email: pending.email,
      accessToken: tokens.accessToken,
      accessTokenExpiresAt: tokens.expiresAt,
      refreshToken: tokens.refreshToken,
      chargePoints,
      vehicles,
      connectionUuid: chargePoint?.connectionUuid ?? null,
      priceConnectionUuid,
      chargePointUuid: chargePoint?.chargePointUuid ?? null,
      vehicleUuid: vehicle?.vehicleUuid ?? null,
      linkedAt: now.toISOString(),
      linkedByDevice: deviceId,
      expiredNotifiedAt: null
    };
    await this.tableClient.upsertEntity(TABLE, toLinkRow(apiKeyHash, link), 'Replace');
    await this.tableClient.deleteEntity(TABLE, apiKeyHash, PENDING_LOGIN_ROW_PREFIX + loginId);
    return link;
  }

  /** The stored link, or null when not linked */
  async getLink(apiKeyHash: string): Promise<ZonneplanLink | null> {
    const row = await this.tableClient.getEntity<ZonneplanLinkRow>(TABLE, apiKeyHash, ZONNEPLAN_LINK_ROW_KEY);
    return row ? fromLinkRow(row) : null;
  }

  /**
   * A valid access token, refreshing it when it is about to expire. Concurrent refreshes are
   * resolved with the row's ETag; the link is only marked expired after a re-read confirms
   * nobody else rotated the refresh token in the meantime.
   */
  async getAccessToken(apiKeyHash: string, options: { forceRefresh?: boolean; now?: Date } = {}): Promise<string> {
    const now = options.now ?? new Date();
    const current = await this.tableClient.getEntityWithEtag<ZonneplanLinkRow>(TABLE, apiKeyHash, ZONNEPLAN_LINK_ROW_KEY);
    if (!current) throw new LinkError('NOT_LINKED', 'Zonneplan is not linked');
    const link = fromLinkRow(current.entity);
    if (link.status !== 'linked') throw new ZonneplanError('AUTH_EXPIRED', 'Zonneplan link has expired');

    const expiresAt = new Date(link.accessTokenExpiresAt).getTime();
    if (!options.forceRefresh && expiresAt - now.getTime() > REFRESH_MARGIN_MS) {
      return link.accessToken;
    }

    let tokens;
    try {
      tokens = await this.zonneplan.refresh(link.refreshToken);
    } catch (error) {
      if (error instanceof ZonneplanError && error.code === 'AUTH_EXPIRED') {
        const latest = await this.getLink(apiKeyHash);
        if (latest && latest.status === 'linked' && latest.refreshToken !== link.refreshToken) {
          return latest.accessToken; // another invocation rotated it first
        }
        await this.markExpired(apiKeyHash);
      }
      throw error;
    }

    const updated = toLinkRow(apiKeyHash, {
      ...link,
      accessToken: tokens.accessToken,
      accessTokenExpiresAt: tokens.expiresAt,
      refreshToken: tokens.refreshToken
    });
    if (await this.tableClient.updateEntityIfMatch(TABLE, updated, current.etag)) {
      return tokens.accessToken;
    }
    // Lost the race: someone else stored a fresher pair; use theirs
    const latest = await this.getLink(apiKeyHash);
    return latest?.accessToken ?? tokens.accessToken;
  }

  /** Run a Zonneplan call with a valid token; on a 401 refresh once and retry */
  async withAccessToken<T>(apiKeyHash: string, call: (accessToken: string) => Promise<T>): Promise<T> {
    const token = await this.getAccessToken(apiKeyHash);
    try {
      return await call(token);
    } catch (error) {
      if (!(error instanceof ZonneplanError) || error.code !== 'AUTH_EXPIRED') throw error;
      const fresh = await this.getAccessToken(apiKeyHash, { forceRefresh: true });
      return call(fresh);
    }
  }

  /** Mark the link expired (pauses planning, FR-002); notifies once via onExpired */
  async markExpired(apiKeyHash: string, now = new Date()): Promise<void> {
    const link = await this.getLink(apiKeyHash);
    if (!link) return;
    const notify = !link.expiredNotifiedAt && !!this.onExpired;
    await this.tableClient.upsertEntity(
      TABLE,
      toLinkRow(apiKeyHash, { ...link, status: 'expired', expiredNotifiedAt: notify ? now.toISOString() : link.expiredNotifiedAt }),
      'Replace'
    );
    if (notify) {
      try {
        await this.onExpired!(apiKeyHash);
      } catch (error: any) {
        console.warn(`[ZONNEPLAN] link-expired notification failed: ${error?.message ?? error}`);
      }
    }
  }

  /** Choose charger and vehicle (FR-004); only uuids discovered at login are accepted */
  async updateSettings(apiKeyHash: string, chargePointUuid: string | null, vehicleUuid: string | null): Promise<ZonneplanLink> {
    const link = await this.getLink(apiKeyHash);
    if (!link) throw new LinkError('NOT_LINKED', 'Zonneplan is not linked');

    const chargePoint = chargePointUuid ? link.chargePoints.find((c) => c.chargePointUuid === chargePointUuid) : null;
    if (chargePointUuid && !chargePoint) throw new LinkError('INVALID_SETTING', 'Unknown charge point');
    if (vehicleUuid && !link.vehicles.some((v) => v.vehicleUuid === vehicleUuid)) {
      throw new LinkError('INVALID_SETTING', 'Unknown vehicle');
    }

    const updated: ZonneplanLink = {
      ...link,
      connectionUuid: chargePoint?.connectionUuid ?? null,
      priceConnectionUuid: chargePoint?.connectionUuid ?? link.priceConnectionUuid,
      chargePointUuid: chargePoint?.chargePointUuid ?? null,
      vehicleUuid
    };
    await this.tableClient.upsertEntity(TABLE, toLinkRow(apiKeyHash, updated), 'Replace');
    return updated;
  }

  /** Forget the login and settings (FR-003); the plan at Zonneplan is left alone */
  async unlink(apiKeyHash: string): Promise<void> {
    await this.tableClient.deleteEntity(TABLE, apiKeyHash, ZONNEPLAN_LINK_ROW_KEY);
  }

  /** Link as the app may see it, combined with the last charger observation */
  static toView(link: ZonneplanLink | null, session: PlugSession | null): ZonneplanLinkView {
    return {
      status: link ? link.status : 'not_linked',
      email: link?.email ?? null,
      chargePoints: (link?.chargePoints ?? []).map((c) => ({ chargePointUuid: c.chargePointUuid, label: c.label })),
      selectedChargePointUuid: link?.chargePointUuid ?? null,
      vehicles: link?.vehicles ?? [],
      selectedVehicleUuid: link?.vehicleUuid ?? null,
      carConnected: link && session?.lastCheckedAt ? session.connected : null,
      lastCheckedAt: link ? session?.lastCheckedAt ?? null : null
    };
  }

  /** The connection with an electricity contract (else the first); failure here must not block the login */
  private async discoverPriceConnection(accessToken: string): Promise<string | null> {
    try {
      const connections = await this.zonneplan.listConnections(accessToken);
      const electricity = connections.find((c) => c.contractTypes.some((t) => /electric|elektr|p1/i.test(t)));
      return (electricity ?? connections[0])?.uuid ?? null;
    } catch {
      return null;
    }
  }

  /** Vehicles come with the charger data; failure here must not block the login */
  private async discoverVehicles(accessToken: string, chargePoints: ChargePointRef[]): Promise<VehicleRef[]> {
    if (chargePoints.length === 0) return [];
    try {
      return (await this.zonneplan.getChargePoint(accessToken, chargePoints[0])).vehicles;
    } catch {
      return [];
    }
  }
}

/** Keep the previous choice when still valid, auto-pick when there is exactly one, else none */
function pickSelection<T>(items: T[], id: (item: T) => string, previousId: string | null): T | null {
  const previous = previousId ? items.find((item) => id(item) === previousId) : undefined;
  if (previous) return previous;
  return items.length === 1 ? items[0] : null;
}
