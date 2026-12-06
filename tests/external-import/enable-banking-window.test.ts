/**
 * The sync window. A connection's first sync asks the bank for 90 days of history.
 * A failed account must not move the window forward, or its older transactions are
 * never requested.
 */
import { describe, it, expect } from "vitest";
import { sync, type EnableBankingDeps } from "@/lib/external-import/enable-banking-orchestrator";

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse("2026-12-06T12:00:00Z");

function makeDeps(failing: string[], failStatus?: number) {
  const store = new Map<string, unknown>();
  const requested: Array<{ accountId: string; dateFrom?: string }> = [];
  const accounts: Array<{ id: string; name: string; currency: string; mode: string }> = [];
  const deps = {
    vault: {
      get: async (slot: string) => (store.has(slot) ? JSON.parse(JSON.stringify(store.get(slot))) : null),
      put: async (slot: string, value: unknown) => {
        store.set(slot, JSON.parse(JSON.stringify(value)));
      },
      del: async (slot: string) => {
        store.delete(slot);
      },
    },
    api: {
      getBalances: async () => [],
      iterateTransactions: async function* (accountId: string, opts: { dateFrom?: string }) {
        requested.push({ accountId, dateFrom: opts.dateFrom });
        if (failing.includes(accountId)) {
          throw Object.assign(new Error("bank unavailable"), failStatus ? { httpStatus: failStatus } : {});
        }
        yield [];
      },
    },
    ledger: {
      listAccounts: async () => accounts,
      createAccount: async (name: string, currency: string) => {
        const id = `acc-${name}`;
        accounts.push({ id, name, currency, mode: "manual" });
        return id;
      },
      stage: async () => ({ stagedImportId: "x", newCount: 0, duplicateCount: 0 }),
    },
    now: () => T0,
    defaultCurrency: "EUR",
  };
  return { deps: deps as unknown as EnableBankingDeps, store, requested, failing };
}

describe("sync window", () => {
  it("keeps the window when an account fails, so the next sync still asks for the full history", async () => {
    const { deps, store, requested, failing } = makeDeps(["ext-bad"]);
    store.set("enable-banking", { sessionId: "s", accounts: ["ext-bad"], aspspName: "SEB", aspspCountry: "SE", connectedAt: new Date(T0).toISOString() });

    const first = await sync(deps, { choices: { "ext-bad": { mode: "create" } } });
    expect(first.errors.length).toBe(1);
    expect((store.get("enable-banking") as { lastSyncAt?: string }).lastSyncAt).toBeUndefined();

    // The same account succeeds on the next run. It must still ask for 90 days back.
    failing.length = 0;
    requested.length = 0;
    const second = await sync(deps, { choices: {} });
    expect(second.errors).toEqual([]);
    const expected = new Date(T0 - 90 * DAY).toISOString().slice(0, 10);
    expect(requested[0]?.dateFrom).toBe(expected);
    expect((store.get("enable-banking") as { lastSyncAt?: string }).lastSyncAt).toBe(new Date(T0).toISOString());
  });
  it("asks for 90 days when the full-history option is set, even after a recent sync", async () => {
    const { deps, store, requested } = makeDeps([]);
    store.set("enable-banking", { sessionId: "s", accounts: ["ext-ok"], aspspName: "SEB", aspspCountry: "SE", connectedAt: new Date(T0).toISOString(), lastSyncAt: new Date(T0 - DAY).toISOString() });

    const result = await sync(deps, { choices: { "ext-ok": { mode: "create" } }, fullHistory: true });
    expect(result.errors).toEqual([]);
    expect(requested[0]?.dateFrom).toBe(new Date(T0 - 90 * DAY).toISOString().slice(0, 10));
  });
  it("keeps the window while an account is still unmapped, so linking it later still gets 90 days", async () => {
    const { deps, store, requested } = makeDeps([]);
    store.set("enable-banking", { sessionId: "s", accounts: ["ext-new"], aspspName: "SEB", aspspCountry: "SE", connectedAt: new Date(T0).toISOString() });

    // First sync: nothing is linked yet, so the account is only reported as unmapped.
    const first = await sync(deps, {});
    expect(first.unmapped.length).toBe(1);
    expect((store.get("enable-banking") as { lastSyncAt?: string }).lastSyncAt).toBeUndefined();

    // The user links it now. The history window must still be the full 90 days.
    requested.length = 0;
    const second = await sync(deps, { choices: { "ext-new": { mode: "create" } } });
    expect(second.errors).toEqual([]);
    expect(requested[0]?.dateFrom).toBe(new Date(T0 - 90 * DAY).toISOString().slice(0, 10));
  });
  it("never asks for more than 90 days, even when the last sync is old and an account is still unmapped", async () => {
    const { deps, store, requested } = makeDeps([]);
    store.set("enable-banking", { sessionId: "s", accounts: ["ext-new", "ext-other"], aspspName: "SEB", aspspCountry: "SE", connectedAt: new Date(T0).toISOString(), lastSyncAt: new Date(T0 - 200 * DAY).toISOString() });

    // ext-other stays unmapped, so the window is held. The fetch must still start 90 days back.
    const result = await sync(deps, { choices: { "ext-new": { mode: "create" } } });
    expect(result.unmapped.map((u) => u.externalId)).toEqual(["ext-other"]);
    expect(requested[0]?.dateFrom).toBe(new Date(T0 - 90 * DAY).toISOString().slice(0, 10));
  });
  it("saves the mapping of an account created earlier in the run when the bank session has expired", async () => {
    const { deps, store } = makeDeps(["ext-new"], 401);
    store.set("enable-banking", { sessionId: "s", accounts: ["ext-new"], aspspName: "SEB", aspspCountry: "SE", connectedAt: new Date(T0).toISOString() });

    await expect(sync(deps, { choices: { "ext-new": { mode: "create" } } })).rejects.toThrow("expired");
    // The account was created before the bank refused the request. Its mapping must
    // survive, or the next sync after reconnecting creates a duplicate.
    expect((store.get("enable-banking-accounts") as Record<string, string>)["ext-new"]).toBe("acc-SEB 1");
  });
});
