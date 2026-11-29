import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { schema, type Db } from '../db/index.js';

/**
 * Secrets vault: AES-256-GCM, key `SECRETS_KEY` (32 B hex) from `.env`.
 * The ciphertext is bound to the secret id (AAD), so it cannot be moved to another row.
 * Secrets are never returned to the browser – routes only show whether a value is set.
 *
 * Format: `v1:<base64(iv 12 B | tag 16 B | ciphertext)>`.
 */

export class SecretsError extends Error {
  constructor(
    message: string,
    readonly statusCode = 503,
  ) {
    super(message);
  }
}

export const NO_SECRETS_KEY =
  'SECRETS_KEY is missing in .env (32 B hex, generate with: openssl rand -hex 32) – without it secrets (ICS address, Google token) cannot be saved.';

/** 64 hex characters → 32 B key; otherwise null. */
export function parseSecretsKey(hex: string | null | undefined): Buffer | null {
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  return Buffer.from(hex, 'hex');
}

export function encryptSecret(key: Buffer, plaintext: string, aad: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `v1:${Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64')}`;
}

export function decryptSecret(key: Buffer, value: string, aad: string): string {
  if (!value.startsWith('v1:')) throw new SecretsError('Unknown secret format');
  const raw = Buffer.from(value.slice(3), 'base64');
  if (raw.length < 28) throw new SecretsError('Corrupted secret');
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    throw new SecretsError('The secret cannot be decrypted – did SECRETS_KEY change?');
  }
}

export class SecretStore {
  private readonly key: Buffer | null;

  constructor(
    private readonly db: Db,
    keyHex: string | null,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.key = parseSecretsKey(keyHex);
  }

  /** true = the key is set, secrets can be stored */
  get available(): boolean {
    return this.key !== null;
  }

  private requireKey(): Buffer {
    if (!this.key) throw new SecretsError(NO_SECRETS_KEY);
    return this.key;
  }

  set(id: string, plaintext: string): void {
    const value = encryptSecret(this.requireKey(), plaintext, id);
    const at = this.now().toISOString();
    this.db
      .insert(schema.secrets)
      .values({ id, value, createdAt: at, updatedAt: at })
      .onConflictDoUpdate({ target: schema.secrets.id, set: { value, updatedAt: at } })
      .run();
  }

  /** null = the secret does not exist; error = the key is missing or decryption failed */
  get(id: string): string | null {
    const row = this.db.select().from(schema.secrets).where(eq(schema.secrets.id, id)).get();
    if (!row) return null;
    return decryptSecret(this.requireKey(), row.value, id);
  }

  has(id: string): boolean {
    return !!this.db.select({ id: schema.secrets.id }).from(schema.secrets).where(eq(schema.secrets.id, id)).get();
  }

  delete(id: string): void {
    this.db.delete(schema.secrets).where(eq(schema.secrets.id, id)).run();
  }
}
