import { del, get, set } from "idb-keyval";
import type { KeyMetadataVerification } from "./api-client";

export type ProviderKeyStatus =
  | "valid"
  | "rate_limited"
  | "invalid"
  | "model_unavailable"
  | "unreachable";

export interface ProviderVerificationRecord {
  version: 1;
  provider_id: string;
  key_fingerprint: string;
  status: ProviderKeyStatus;
  checked_at: string;
  next_check_at: string;
  retry_attempts?: number;
  verification?: KeyMetadataVerification;
}

const STORE_PREFIX = "assembly:provider-verification:v1:";
export const PROVIDER_VERIFICATION_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const RATE_LIMIT_RETRY_MS = 5 * 60 * 1000;
const UNREACHABLE_RETRY_MS = 2 * 60 * 1000;

function storageKey(providerId: string): string {
  return `${STORE_PREFIX}${encodeURIComponent(providerId)}`;
}

function isStatus(value: unknown): value is ProviderKeyStatus {
  return value === "valid"
    || value === "rate_limited"
    || value === "invalid"
    || value === "model_unavailable"
    || value === "unreachable";
}

function isVerification(value: unknown): value is KeyMetadataVerification {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<KeyMetadataVerification>;
  return typeof item.checked_at === "string"
    && typeof item.provider_enabled === "boolean"
    && typeof item.model_catalog_checked === "boolean"
    && Array.isArray(item.models)
    && Array.isArray(item.observed_quotas)
    && Array.isArray(item.unverified_fields)
    && typeof item.quota_metadata_ready === "boolean"
    && typeof item.note === "string";
}

function isRecord(value: unknown): value is ProviderVerificationRecord {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<ProviderVerificationRecord>;
  return item.version === 1
    && typeof item.provider_id === "string"
    && typeof item.key_fingerprint === "string"
    && isStatus(item.status)
    && typeof item.checked_at === "string"
    && typeof item.next_check_at === "string"
    && (item.retry_attempts === undefined || (typeof item.retry_attempts === "number" && Number.isInteger(item.retry_attempts) && item.retry_attempts >= 0))
    && (item.verification === undefined || isVerification(item.verification));
}

async function fingerprint(providerId: string, key: string): Promise<string | null> {
  if (!providerId.trim() || !key.trim() || typeof crypto === "undefined" || !crypto.subtle) {
    return null;
  }
  try {
    const input = new TextEncoder().encode(`assembly-provider-verification:v1\0${providerId}\0${key}`);
    const digest = await crypto.subtle.digest("SHA-256", input);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    // Do not persist verification without a key-scoped identity.
    return null;
  }
}

async function readStored(key: string): Promise<unknown> {
  if (typeof indexedDB !== "undefined") {
    try {
      const value = await get<unknown>(key);
      if (value !== undefined) return value;
    } catch {
      // Metadata is optional; try the local-only fallback below.
    }
  }
  try {
    if (typeof window === "undefined") return undefined;
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) as unknown : undefined;
  } catch {
    return undefined;
  }
}

async function writeStored(key: string, value: ProviderVerificationRecord): Promise<void> {
  if (typeof indexedDB !== "undefined") {
    try {
      await set(key, value);
      return;
    } catch {
      // Keep the non-secret cache best-effort if IndexedDB is unavailable.
    }
  }
  try {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(key, JSON.stringify(value));
    }
  } catch {
    // A failed cache write must never affect key saving or provider execution.
  }
}

/** Read a verification only when it belongs to this exact provider key. */
export async function getProviderVerification(
  providerId: string,
  key: string,
): Promise<ProviderVerificationRecord | null> {
  const keyFingerprint = await fingerprint(providerId, key);
  if (!keyFingerprint) return null;
  const value = await readStored(storageKey(providerId));
  if (!isRecord(value) || value.provider_id !== providerId || value.key_fingerprint !== keyFingerprint) {
    return null;
  }
  return value;
}

/** Persist only non-secret verification metadata and a one-way key fingerprint. */
export async function saveProviderVerification(
  providerId: string,
  key: string,
  status: ProviderKeyStatus,
  verification?: KeyMetadataVerification,
  now = Date.now(),
): Promise<void> {
  const keyFingerprint = await fingerprint(providerId, key);
  if (!keyFingerprint) return;

  const parsedCheck = verification?.checked_at ? Date.parse(verification.checked_at) : Number.NaN;
  const checkedAt = Number.isFinite(parsedCheck) ? new Date(parsedCheck).toISOString() : new Date(now).toISOString();

  const previous = await readStored(storageKey(providerId));
  const previousAttempts = isRecord(previous)
    && previous.key_fingerprint === keyFingerprint
    && previous.status === status
    ? previous.retry_attempts ?? 0
    : 0;
  const isTransient = status === "rate_limited" || status === "unreachable";
  const retryAttempts = isTransient ? Math.min(previousAttempts + 1, 6) : 0;
  const baseDelay = status === "rate_limited" ? RATE_LIMIT_RETRY_MS : UNREACHABLE_RETRY_MS;
  const maxDelay = status === "rate_limited" ? 60 * 60 * 1000 : 30 * 60 * 1000;
  const backoffDelay = isTransient
    ? Math.min(baseDelay * 2 ** (retryAttempts - 1), maxDelay)
    : PROVIDER_VERIFICATION_MAX_AGE_MS;
  // Spread refreshes across the 22–24 hour window and jitter transient retries
  // to avoid synchronized requests when several provider checks fail together.
  const jitterFactor = isTransient ? 0.8 + Math.random() * 0.2 : 0.92 + Math.random() * 0.08;
  const jitteredDelay = Math.round(backoffDelay * jitterFactor);

  const record: ProviderVerificationRecord = {
    version: 1,
    provider_id: providerId,
    key_fingerprint: keyFingerprint,
    status,
    checked_at: checkedAt,
    next_check_at: new Date(now + jitteredDelay).toISOString(),
    retry_attempts: retryAttempts,
    ...(verification ? { verification } : {}),
  };
  await writeStored(storageKey(providerId), record);
}

/** Ensure a cached check still describes the provider's current config. */
export function providerVerificationMatchesProvider(
  record: ProviderVerificationRecord | null,
  provider: {
    enabled: boolean;
    limits_ready?: boolean;
    limits_issue?: string | null;
    models: Array<{ id: string }>;
  },
): boolean {
  if (!record) return false;
  if (!record.verification) {
    return record.status === "invalid"
      || record.status === "rate_limited"
      || record.status === "unreachable";
  }
  const verification = record.verification;
  if (!verification.model_catalog_checked || verification.provider_enabled !== provider.enabled) {
    return false;
  }
  if (
    provider.limits_ready !== undefined
    && verification.quota_metadata_ready !== provider.limits_ready
  ) return false;
  if (
    provider.limits_issue !== undefined
    && (verification.quota_metadata_issue ?? null) !== (provider.limits_issue ?? null)
  ) return false;

  const expected = provider.models.map(model => model.id).sort();
  const checked = verification.models.map(model => model.id).sort();
  return expected.length === checked.length
    && expected.every((modelId, index) => modelId === checked[index]);
}

/** True when this result should be checked again (including transient failures). */
export function isProviderVerificationDue(
  record: ProviderVerificationRecord | null,
  now = Date.now(),
): boolean {
  if (!record) return true;
  const nextCheck = Date.parse(record.next_check_at);
  if (!Number.isFinite(nextCheck)) return true;
  return now >= nextCheck || now < Date.parse(record.checked_at) - 5 * 60 * 1000;
}

export async function deleteProviderVerification(providerId: string): Promise<void> {
  const key = storageKey(providerId);
  try {
    if (typeof indexedDB !== "undefined") await del(key);
  } catch {
    // Continue to the fallback cleanup.
  }
  try {
    if (typeof window !== "undefined") window.localStorage.removeItem(key);
  } catch {
    // Metadata cleanup is best-effort and contains no credential material.
  }
}

export async function clearProviderVerifications(providerIds: string[]): Promise<void> {
  await Promise.all(providerIds.map(providerId => deleteProviderVerification(providerId)));
}
