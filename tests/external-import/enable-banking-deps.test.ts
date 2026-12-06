/**
 * The default dependencies must not need the bank to be configured. The status
 * and disconnect routes build them on every request; if building the bank client
 * failed up front, the settings card would show "Request failed" on a server
 * where Enable Banking is not set up. A bank call still fails clearly.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/db", () => ({ db: {}, schema: {} }));
vi.mock("@/lib/crypto/envelope", () => ({ tryDecryptField: vi.fn() }));
vi.mock("@/lib/crypto/encrypted-columns", () => ({ buildNameFields: vi.fn() }));
vi.mock("@/lib/queries", () => ({ createAccount: vi.fn() }));
vi.mock("@/lib/import/stage-statement-file", () => ({ writeStagedImport: vi.fn() }));
vi.mock("@/lib/import/advance-by-mode", () => ({ advanceStagedImportByMode: vi.fn() }));
vi.mock("@/lib/external-import/credentials", () => ({
  loadConnectorCredentials: vi.fn(),
  saveConnectorCredentials: vi.fn(),
  deleteConnectorCredentials: vi.fn(),
}));

import { createDefaultDeps, EnableBankingFlowError } from "@/lib/external-import/enable-banking-orchestrator";

describe("createDefaultDeps without Enable Banking configured", () => {
  const saved = { id: process.env.EB_APPLICATION_ID, key: process.env.EB_PRIVATE_KEY, path: process.env.EB_PRIVATE_KEY_PATH };

  beforeEach(() => {
    delete process.env.EB_APPLICATION_ID;
    delete process.env.EB_PRIVATE_KEY;
    delete process.env.EB_PRIVATE_KEY_PATH;
  });

  afterEach(() => {
    if (saved.id !== undefined) process.env.EB_APPLICATION_ID = saved.id;
    if (saved.key !== undefined) process.env.EB_PRIVATE_KEY = saved.key;
    if (saved.path !== undefined) process.env.EB_PRIVATE_KEY_PATH = saved.path;
  });

  it("builds the dependencies without throwing", () => {
    expect(() => createDefaultDeps("user-1", Buffer.alloc(32))).not.toThrow();
  });

  it("reports the configuration error only when a bank call is made", async () => {
    const deps = createDefaultDeps("user-1", Buffer.alloc(32));
    await expect(deps.api.createSession("code")).rejects.toBeInstanceOf(EnableBankingFlowError);
    await expect(deps.api.createSession("code")).rejects.toThrow("not configured");
  });

  it("fails every bank operation with the configuration error", async () => {
    const deps = createDefaultDeps("user-1", Buffer.alloc(32));
    await expect(
      deps.api.startAuthorization({
        aspspName: "Mock ASPSP",
        aspspCountry: "FI",
        redirectUrl: "http://localhost:3000/cb",
        state: "s",
        validUntil: new Date(),
      }),
    ).rejects.toBeInstanceOf(EnableBankingFlowError);
    await expect(deps.api.getBalances("acc-1")).rejects.toBeInstanceOf(EnableBankingFlowError);
    await expect(
      (async () => {
        for await (const _page of deps.api.iterateTransactions("acc-1", {})) {
          // not reached
        }
      })(),
    ).rejects.toBeInstanceOf(EnableBankingFlowError);
  });

  it("uses the real client once it is configured", async () => {
    process.env.EB_APPLICATION_ID = "app-1";
    process.env.EB_PRIVATE_KEY = "not-a-real-key";
    const deps = createDefaultDeps("user-1", Buffer.alloc(32));
    // Configured, so the call goes to the real client and fails there (bad key),
    // not with the configuration error.
    const err = await deps.api.createSession("code").catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(EnableBankingFlowError);
  });
});
