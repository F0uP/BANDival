import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/*
 * Server secret handling:
 * - AUTH_SECRET must be long and random (sessions, tokens and encryption keys are derived from it)
 * - secrets that must be readable again (TOTP keys) are stored encrypted with AES-256-GCM
 */

const MIN_SECRET_LENGTH = 32;
const PREFIX = "enc:v1:";

export class ConfigurationError extends Error {}

export function authSecret(): string {
  const value = process.env.AUTH_SECRET;
  if (!value) throw new ConfigurationError("AUTH_SECRET ist nicht konfiguriert (z. B. `openssl rand -base64 48`).");
  if (value.length < MIN_SECRET_LENGTH) {
    throw new ConfigurationError(`AUTH_SECRET ist zu kurz – mindestens ${MIN_SECRET_LENGTH} zufällige Zeichen (z. B. \`openssl rand -base64 48\`).`);
  }
  return value;
}

/**
 * Previous secret during a rotation (AUTH_SECRET_PREVIOUS). Sessions, invites and links signed with it become
 * invalid, but encrypted 2FA keys and recovery codes stay usable and are re-encrypted on the next login.
 */
export function previousAuthSecret(): string | null {
  const value = process.env.AUTH_SECRET_PREVIOUS?.trim();
  return value && value.length >= MIN_SECRET_LENGTH && value !== process.env.AUTH_SECRET ? value : null;
}

function keyFrom(secret: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, "bandival", "secret-box:v1", 32));
}

function encryptionKey(): Buffer {
  return keyFrom(authSecret());
}

function decryptWith(key: Buffer, stored: string): string | null {
  try {
    const raw = Buffer.from(stored.slice(PREFIX.length), "base64url");
    const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/** Encrypts a secret for storage in the database. */
export function sealSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
}

/** Decrypts a stored secret; legacy plaintext values are returned as they are. Null if it cannot be decrypted. */
export function openSecret(stored: string | null | undefined): string | null {
  return openSecretRotating(stored)?.value ?? null;
}

/**
 * Like openSecret, but also tries AUTH_SECRET_PREVIOUS. `needsReseal` is true for plaintext legacy values and
 * values encrypted with the previous secret – callers should store sealSecret(value) again.
 */
export function openSecretRotating(stored: string | null | undefined): { value: string; needsReseal: boolean } | null {
  if (!stored) return null;
  if (!stored.startsWith(PREFIX)) return { value: stored, needsReseal: true };
  const current = decryptWith(encryptionKey(), stored);
  if (current !== null) return { value: current, needsReseal: false };
  const previous = previousAuthSecret();
  const old = previous ? decryptWith(keyFrom(previous), stored) : null;
  return old !== null ? { value: old, needsReseal: true } : null;
}

export function isSealed(stored: string | null | undefined): boolean {
  return Boolean(stored?.startsWith(PREFIX));
}
