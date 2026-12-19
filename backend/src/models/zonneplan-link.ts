import { StoredEntity } from '../clients/entity-store';
import { ChargePointRef, VehicleRef } from '../clients/zonneplan-client';

export const ZONNEPLAN_LINK_ROW_KEY = 'zonneplan-link';
export const PENDING_LOGIN_ROW_PREFIX = 'zonneplan-login:';

/** The household's Zonneplan login plus chosen charger/vehicle. Tokens are secrets: never return or log them. */
export interface ZonneplanLink {
  status: 'linked' | 'expired';
  email: string;
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string;
  chargePoints: ChargePointRef[];
  vehicles: VehicleRef[];
  connectionUuid: string | null;
  /** Connection whose prices the laadsturing uses; the charger's connection when there is one */
  priceConnectionUuid: string | null;
  chargePointUuid: string | null;
  vehicleUuid: string | null;
  linkedAt: string;
  linkedByDevice: string;
  expiredNotifiedAt: string | null;
}

/** Table row for ZonneplanLink (HouseholdSchedules, rowKey "zonneplan-link"); lists stored as JSON, nulls omitted */
export interface ZonneplanLinkRow extends StoredEntity {
  status: 'linked' | 'expired';
  email: string;
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string;
  chargePointsJson: string;
  vehiclesJson: string;
  connectionUuid?: string;
  priceConnectionUuid?: string;
  chargePointUuid?: string;
  vehicleUuid?: string;
  linkedAt: string;
  linkedByDevice: string;
  expiredNotifiedAt?: string;
}

/** An OTP login in progress (≤ 15 min). codeVerifier is the PKCE secret and never leaves the backend. */
export interface PendingLoginRow extends StoredEntity {
  email: string;
  authSession: string;
  codeVerifier: string;
  createdAt: string;
}

/** Domain object → table row (drops nulls; Table Storage has no null) */
export function toLinkRow(apiKeyHash: string, link: ZonneplanLink): ZonneplanLinkRow {
  const row: ZonneplanLinkRow = {
    partitionKey: apiKeyHash,
    rowKey: ZONNEPLAN_LINK_ROW_KEY,
    status: link.status,
    email: link.email,
    accessToken: link.accessToken,
    accessTokenExpiresAt: link.accessTokenExpiresAt,
    refreshToken: link.refreshToken,
    chargePointsJson: JSON.stringify(link.chargePoints),
    vehiclesJson: JSON.stringify(link.vehicles),
    linkedAt: link.linkedAt,
    linkedByDevice: link.linkedByDevice
  };
  if (link.connectionUuid) row.connectionUuid = link.connectionUuid;
  if (link.priceConnectionUuid) row.priceConnectionUuid = link.priceConnectionUuid;
  if (link.chargePointUuid) row.chargePointUuid = link.chargePointUuid;
  if (link.vehicleUuid) row.vehicleUuid = link.vehicleUuid;
  if (link.expiredNotifiedAt) row.expiredNotifiedAt = link.expiredNotifiedAt;
  return row;
}

/** Table row → domain object (only known fields, so SDK metadata like etag never leaks into writes) */
export function fromLinkRow(row: ZonneplanLinkRow): ZonneplanLink {
  return {
    status: row.status,
    email: row.email,
    accessToken: row.accessToken,
    accessTokenExpiresAt: row.accessTokenExpiresAt,
    refreshToken: row.refreshToken,
    chargePoints: row.chargePointsJson ? JSON.parse(row.chargePointsJson) : [],
    vehicles: row.vehiclesJson ? JSON.parse(row.vehiclesJson) : [],
    connectionUuid: row.connectionUuid ?? null,
    priceConnectionUuid: row.priceConnectionUuid ?? null,
    chargePointUuid: row.chargePointUuid ?? null,
    vehicleUuid: row.vehicleUuid ?? null,
    linkedAt: row.linkedAt,
    linkedByDevice: row.linkedByDevice,
    expiredNotifiedAt: row.expiredNotifiedAt ?? null
  };
}
