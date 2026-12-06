// Enable Banking operator configuration, set from Settings on self-hosted installs.
//
// The application id is not secret. The RSA private key is stored only as
// AES-256-GCM ciphertext, under a key derived from PF_STAGING_KEY with HKDF and a
// label of its own, so the staging key itself is never used directly. The key is
// never returned to the browser and never logged. Only a fingerprint (a hash of the
// public key) is shown back.
//
// Precedence when the bank client is built: environment variables (EB_APPLICATION_ID
// with EB_PRIVATE_KEY or EB_PRIVATE_KEY_PATH) win, then the stored row. The stored row
// is read only when PF_SELF_HOSTED=true, so the managed cloud never uses it.

import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, hkdfSync, randomBytes, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { db, schema } from "@/db";

/** The environment variables this module reads. Any string map works, so tests can pass partial envs. */
type EnvLike = Record<string, string | undefined>;

/** A user-facing problem with the operator configuration. The message is safe to show. */
export class OperatorConfigError extends Error {
  constructor(
    message: string,
    public status: number = 400,
  ) {
    super(message);
    this.name = "OperatorConfigError";
  }
}

const CONFIG_ROW_ID = 1;
const KEY_LABEL = "finlynq:enable-banking:operator-key:v1";
const CIPHER_PREFIX = "v1:";
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** A PEM private key is a few kilobytes. Anything larger is not a key. */
export const MAX_PEM_LENGTH = 20_000;
const APPLICATION_ID_PATTERN = /^[A-Za-z0-9._-]{4,100}$/;

/** True only on installs that opted in. The managed cloud does not set it. */
export function isSelfHostedInstall(env: EnvLike = process.env): boolean {
  return env.PF_SELF_HOSTED === "true";
}

const CALLBACK_PATH = "/api/settings/bank-feeds/enable-banking/callback";

/**
 * The public origin of this server. Behind a tunnel or reverse proxy the request origin
 * can be the local address, which the bank does not have registered. PF_PUBLIC_URL, when
 * set, is the public address and is used instead.
 */
export function publicOrigin(requestOrigin: string, env: EnvLike = process.env): string {
  const configured = env.PF_PUBLIC_URL?.trim();
  try {
    return new URL(configured || requestOrigin).origin;
  } catch {
    throw new OperatorConfigError("PF_PUBLIC_URL must be a full address such as https://finlynq.example.com.", 500);
  }
}

/** The address the bank sends the user back to, on the public origin. */
export function bankRedirectUri(requestOrigin: string, env: EnvLike = process.env): string {
  return new URL(CALLBACK_PATH, publicOrigin(requestOrigin, env)).toString();
}

function protectionKey(env: EnvLike): Buffer {
  const raw = env.PF_STAGING_KEY;
  if (!raw || raw.length < 32) {
    throw new OperatorConfigError(
      "Set PF_STAGING_KEY (32 or more characters) on the server before storing the Enable Banking key.",
      503,
    );
  }
  return Buffer.from(hkdfSync("sha256", Buffer.from(raw, "utf8"), Buffer.alloc(0), KEY_LABEL, 32));
}

export function encryptPrivateKey(pem: string, env: EnvLike = process.env): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", protectionKey(env), iv);
  const body = Buffer.concat([cipher.update(pem, "utf8"), cipher.final()]);
  return CIPHER_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
}

export function decryptPrivateKey(stored: string, env: EnvLike = process.env): string {
  if (!stored.startsWith(CIPHER_PREFIX)) {
    throw new OperatorConfigError("The stored Enable Banking key is in an unknown format.", 500);
  }
  const buf = Buffer.from(stored.slice(CIPHER_PREFIX.length), "base64");
  if (buf.length <= IV_BYTES + TAG_BYTES) {
    throw new OperatorConfigError("The stored Enable Banking key is damaged. Save it again in Settings.", 500);
  }
  const decipher = createDecipheriv("aes-256-gcm", protectionKey(env), buf.subarray(0, IV_BYTES));
  decipher.setAuthTag(buf.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  try {
    return Buffer.concat([decipher.update(buf.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString("utf8");
  } catch {
    throw new OperatorConfigError(
      "The stored Enable Banking key cannot be read. If PF_STAGING_KEY changed, save the key again in Settings.",
      500,
    );
  }
}

/**
 * Checks that the text is an RSA private key and returns a fingerprint of its
 * public half. The error never echoes the input, so a bad paste cannot leak into a log.
 */
export function describePrivateKey(pem: string): { fingerprint: string } {
  if (pem.length > MAX_PEM_LENGTH) {
    throw new OperatorConfigError("That does not look like a PEM private key.", 400);
  }
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new OperatorConfigError("That is not a valid PEM private key.", 400);
  }
  if (key.type !== "private" || key.asymmetricKeyType !== "rsa") {
    throw new OperatorConfigError("The key must be an RSA private key.", 400);
  }
  const der = createPublicKey(key).export({ type: "spki", format: "der" });
  return { fingerprint: createHash("sha256").update(der).digest("hex").slice(0, 32) };
}

// ─── Storage (one row) ──────────────────────────────────────────────────────

export interface OperatorConfigRow {
  applicationId: string;
  privateKeyCipher: string;
  keyFingerprint: string;
  updatedAt: Date;
  updatedBy: string;
}

export interface OperatorConfigStore {
  read(): Promise<OperatorConfigRow | null>;
  write(row: Omit<OperatorConfigRow, "updatedAt">): Promise<void>;
  remove(): Promise<void>;
}

export function createDbOperatorConfigStore(): OperatorConfigStore {
  const table = schema.enableBankingOperatorConfig;
  return {
    async read() {
      const [row] = await db.select().from(table).where(eq(table.id, CONFIG_ROW_ID)).limit(1);
      if (!row) return null;
      return {
        applicationId: row.applicationId,
        privateKeyCipher: row.privateKeyCipher,
        keyFingerprint: row.keyFingerprint,
        updatedAt: row.updatedAt,
        updatedBy: row.updatedBy,
      };
    },
    async write(row) {
      const now = new Date();
      await db
        .insert(table)
        .values({ id: CONFIG_ROW_ID, ...toColumns(row), updatedAt: now })
        .onConflictDoUpdate({ target: table.id, set: { ...toColumns(row), updatedAt: now } });
    },
    async remove() {
      await db.delete(table).where(eq(table.id, CONFIG_ROW_ID));
    },
  };
}

function toColumns(row: Omit<OperatorConfigRow, "updatedAt">) {
  return {
    applicationId: row.applicationId,
    privateKeyCipher: row.privateKeyCipher,
    keyFingerprint: row.keyFingerprint,
    updatedBy: row.updatedBy,
  };
}

// ─── Status, save, clear ─────────────────────────────────────────────────────

export interface OperatorConfigStatus {
  selfHosted: boolean;
  /** Where the bank credentials come from, or null when nothing is configured. */
  source: "environment" | "database" | null;
  applicationId: string | null;
  keyFingerprint: string | null;
  updatedAt: string | null;
}

export async function getOperatorConfigStatus(
  store: OperatorConfigStore,
  env: EnvLike = process.env,
): Promise<OperatorConfigStatus> {
  const selfHosted = isSelfHostedInstall(env);
  if (env.EB_APPLICATION_ID && (env.EB_PRIVATE_KEY || env.EB_PRIVATE_KEY_PATH)) {
    return { selfHosted, source: "environment", applicationId: env.EB_APPLICATION_ID, keyFingerprint: null, updatedAt: null };
  }
  const empty: OperatorConfigStatus = { selfHosted, source: null, applicationId: null, keyFingerprint: null, updatedAt: null };
  if (!selfHosted) return empty;
  const row = await store.read();
  if (!row) return empty;
  return {
    selfHosted,
    source: "database",
    applicationId: row.applicationId,
    keyFingerprint: row.keyFingerprint,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function saveOperatorConfig(
  store: OperatorConfigStore,
  input: { applicationId: string; privateKeyPem: string; updatedBy: string },
  env: EnvLike = process.env,
): Promise<{ fingerprint: string }> {
  requireSelfHosted(env);
  const applicationId = input.applicationId.trim();
  if (!APPLICATION_ID_PATTERN.test(applicationId)) {
    throw new OperatorConfigError("The application id has an unexpected format.", 400);
  }
  const { fingerprint } = describePrivateKey(input.privateKeyPem);
  const privateKeyCipher = encryptPrivateKey(input.privateKeyPem, env);
  await store.write({ applicationId, privateKeyCipher, keyFingerprint: fingerprint, updatedBy: input.updatedBy });
  return { fingerprint };
}

export async function clearOperatorConfig(store: OperatorConfigStore, env: EnvLike = process.env): Promise<void> {
  requireSelfHosted(env);
  await store.remove();
}

function requireSelfHosted(env: EnvLike): void {
  if (!isSelfHostedInstall(env)) {
    throw new OperatorConfigError("Enable Banking setup is only available on self-hosted installs.", 404);
  }
}

// ─── Credentials for the bank client ────────────────────────────────────────

export interface BankCredentials {
  applicationId: string;
  privateKeyPem: string;
}

/** Null when nothing is configured. Throws OperatorConfigError when the stored key cannot be read. */
export async function loadBankCredentials(
  store: OperatorConfigStore,
  env: EnvLike = process.env,
): Promise<BankCredentials | null> {
  if (env.EB_APPLICATION_ID && env.EB_PRIVATE_KEY) {
    return { applicationId: env.EB_APPLICATION_ID, privateKeyPem: env.EB_PRIVATE_KEY };
  }
  if (env.EB_APPLICATION_ID && env.EB_PRIVATE_KEY_PATH) {
    return { applicationId: env.EB_APPLICATION_ID, privateKeyPem: readFileSync(env.EB_PRIVATE_KEY_PATH, "utf8") };
  }
  if (!isSelfHostedInstall(env)) return null;
  const row = await store.read();
  if (!row) return null;
  return { applicationId: row.applicationId, privateKeyPem: decryptPrivateKey(row.privateKeyCipher, env) };
}
