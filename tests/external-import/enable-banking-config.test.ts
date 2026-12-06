/**
 * Operator configuration for Enable Banking (self-hosted installs). Uses real keys
 * and real encryption; the database is replaced by an in-memory store.
 */
import { describe, it, expect, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";

vi.mock("@/db", () => ({ db: {}, schema: { enableBankingOperatorConfig: {} } }));

import {
  OperatorConfigError,
  clearOperatorConfig,
  decryptPrivateKey,
  describePrivateKey,
  encryptPrivateKey,
  getOperatorConfigStatus,
  isSelfHostedInstall,
  loadBankCredentials,
  saveOperatorConfig,
  type OperatorConfigRow,
  type OperatorConfigStore,
} from "@/lib/external-import/enable-banking-config";

const rsa = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey as string;

const ec = generateKeyPairSync("ec", {
  namedCurve: "P-256",
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey as string;

const STAGING = "s".repeat(40);
const selfHosted: Record<string, string | undefined> = { PF_SELF_HOSTED: "true", PF_STAGING_KEY: STAGING };

function memoryStore(initial: OperatorConfigRow | null = null) {
  let row: OperatorConfigRow | null = initial;
  const store: OperatorConfigStore & { reads: number } = {
    reads: 0,
    async read() {
      this.reads += 1;
      return row;
    },
    async write(next) {
      row = { ...next, updatedAt: new Date("2026-12-04T10:00:00Z") };
    },
    async remove() {
      row = null;
    },
  };
  return store;
}

describe("encryption of the private key", () => {
  it("round-trips and never stores the key in the clear", () => {
    const cipher = encryptPrivateKey(rsa, selfHosted);
    expect(cipher.startsWith("v1:")).toBe(true);
    expect(cipher).not.toContain("BEGIN PRIVATE KEY");
    expect(decryptPrivateKey(cipher, selfHosted)).toBe(rsa);
  });

  it("cannot be read with a different staging key", () => {
    const cipher = encryptPrivateKey(rsa, selfHosted);
    const other = { PF_STAGING_KEY: "t".repeat(40) };
    expect(() => decryptPrivateKey(cipher, other)).toThrow(OperatorConfigError);
  });

  it("refuses to store anything when PF_STAGING_KEY is missing or short", () => {
    expect(() => encryptPrivateKey(rsa, { PF_STAGING_KEY: "short" })).toThrow(/PF_STAGING_KEY/);
    expect(() => encryptPrivateKey(rsa, {})).toThrow(OperatorConfigError);
  });

  it("detects tampering", () => {
    const cipher = encryptPrivateKey(rsa, selfHosted);
    const bytes = Buffer.from(cipher.slice(3), "base64");
    bytes[bytes.length - 1] ^= 0x01;
    const tampered = "v1:" + bytes.toString("base64");
    expect(() => decryptPrivateKey(tampered, selfHosted)).toThrow(OperatorConfigError);
  });
});

describe("describePrivateKey", () => {
  it("returns a stable fingerprint for an RSA key", () => {
    const a = describePrivateKey(rsa).fingerprint;
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(describePrivateKey(rsa).fingerprint).toBe(a);
  });

  it("rejects text that is not a key, without echoing it", () => {
    const junk = "not a key at all, but it has a secret-looking tail 12345";
    try {
      describePrivateKey(junk);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(OperatorConfigError);
      expect((err as Error).message).not.toContain("secret-looking");
    }
  });

  it("rejects a non-RSA key", () => {
    expect(() => describePrivateKey(ec)).toThrow(/RSA/);
  });
});

describe("the self-hosted gate", () => {
  it("is off unless PF_SELF_HOSTED is exactly true", () => {
    expect(isSelfHostedInstall({})).toBe(false);
    expect(isSelfHostedInstall({ PF_SELF_HOSTED: "1" })).toBe(false);
    expect(isSelfHostedInstall({ PF_SELF_HOSTED: "true" })).toBe(true);
  });

  it("refuses to save on a managed install", async () => {
    const store = memoryStore();
    await expect(
      saveOperatorConfig(store, { applicationId: "app-123", privateKeyPem: rsa, updatedBy: "u" }, { PF_STAGING_KEY: STAGING }),
    ).rejects.toMatchObject({ status: 404 });
    expect(store.reads).toBe(0);
  });

  it("does not read the stored key on a managed install", async () => {
    const store = memoryStore({
      applicationId: "app-123",
      privateKeyCipher: encryptPrivateKey(rsa, selfHosted),
      keyFingerprint: "x",
      updatedAt: new Date(),
      updatedBy: "u",
    });
    expect(await loadBankCredentials(store, { PF_STAGING_KEY: STAGING })).toBeNull();
    expect(store.reads).toBe(0);
  });
});

describe("saving, reading and clearing", () => {
  it("saves encrypted, reports the database source, and loads the key back", async () => {
    const store = memoryStore();
    const { fingerprint } = await saveOperatorConfig(
      store,
      { applicationId: "  app-123  ", privateKeyPem: rsa, updatedBy: "admin-1" },
      selfHosted,
    );
    expect(store.reads).toBe(0);
    const stored = await store.read();
    expect(stored?.applicationId).toBe("app-123");
    expect(stored?.privateKeyCipher).not.toContain("BEGIN");
    expect(stored?.keyFingerprint).toBe(fingerprint);

    const status = await getOperatorConfigStatus(store, selfHosted);
    expect(status).toMatchObject({ selfHosted: true, source: "database", applicationId: "app-123", keyFingerprint: fingerprint });
    expect(JSON.stringify(status)).not.toContain("BEGIN");

    expect(await loadBankCredentials(store, selfHosted)).toEqual({ applicationId: "app-123", privateKeyPem: rsa });
  });

  it("rejects a malformed application id", async () => {
    await expect(
      saveOperatorConfig(memoryStore(), { applicationId: "no spaces allowed!", privateKeyPem: rsa, updatedBy: "u" }, selfHosted),
    ).rejects.toThrow(/application id/);
  });

  it("clears the stored key", async () => {
    const store = memoryStore();
    await saveOperatorConfig(store, { applicationId: "app-123", privateKeyPem: rsa, updatedBy: "u" }, selfHosted);
    await clearOperatorConfig(store, selfHosted);
    expect(await getOperatorConfigStatus(store, selfHosted)).toMatchObject({ source: null, applicationId: null });
    expect(await loadBankCredentials(store, selfHosted)).toBeNull();
  });
});

describe("precedence", () => {
  it("prefers the environment over the stored key", async () => {
    const store = memoryStore();
    await saveOperatorConfig(store, { applicationId: "stored-app", privateKeyPem: rsa, updatedBy: "u" }, selfHosted);
    const env = { ...selfHosted, EB_APPLICATION_ID: "env-app", EB_PRIVATE_KEY: "env-pem" };
    expect(await loadBankCredentials(store, env)).toEqual({ applicationId: "env-app", privateKeyPem: "env-pem" });
    expect(await getOperatorConfigStatus(store, env)).toMatchObject({ source: "environment", applicationId: "env-app" });
  });

  it("returns null when nothing is configured", async () => {
    expect(await loadBankCredentials(memoryStore(), selfHosted)).toBeNull();
    expect(await getOperatorConfigStatus(memoryStore(), selfHosted)).toMatchObject({ selfHosted: true, source: null });
  });
});
