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
    store.set("enable-banking", { sessionId: "s", accounts: ["ext-ok"], aspspName: "SEB", aspspCountry: "SE", connectedAt: new Date(T0).toISOString() });
    // The account synced a day ago, so its own window is recent.
    store.set("enable-banking-windows", { "ext-ok": new Date(T0 - DAY).toISOString() });

    const result = await sync(deps, { choices: { "ext-ok": { mode: "create" } }, fullHistory: true });
    expect(result.errors).toEqual([]);
    expect(requested[0]?.dateFrom).toBe(new Date(T0 - 90 * DAY).toISOString().slice(0, 10));
  });
  it("gives an account linked later its full 90 days, even though the connection synced before", async () => {
    const { deps, store, requested } = makeDeps([]);
    store.set("enable-banking", { sessionId: "s", accounts: ["ext-new"], aspspName: "SEB", aspspCountry: "SE", connectedAt: new Date(T0).toISOString() });

    // First sync: nothing is linked yet, so the account is only reported as unmapped.
    const first = await sync(deps, {});
    expect(first.unmapped.length).toBe(1);
    // The connection's time is set. The unlinked account has no window of its own, so it does not hold anything back.
    expect((store.get("enable-banking") as { lastSyncAt?: string }).lastSyncAt).toBe(new Date(T0).toISOString());

    // The user links it now. The history window must still be the full 90 days.
    requested.length = 0;
    const second = await sync(deps, { choices: { "ext-new": { mode: "create" } } });
    expect(second.errors).toEqual([]);
    expect(requested[0]?.dateFrom).toBe(new Date(T0 - 90 * DAY).toISOString().slice(0, 10));
  });
  it("gives each account its own window: one linked later still gets 90 days", async () => {
    const { deps, store, requested } = makeDeps([]);
    store.set("enable-banking", { sessionId: "s", accounts: ["ext-1", "ext-2"], aspspName: "SEB", aspspCountry: "SE", connectedAt: new Date(T0).toISOString() });

    await sync(deps, { choices: { "ext-1": { mode: "create" } } });
    // Two days later the second account is linked. The first overlaps its own last sync; the second has no window yet.
    const later = { ...deps, now: () => T0 + 2 * DAY } as EnableBankingDeps;
    requested.length = 0;
    await sync(later, { choices: { "ext-2": { mode: "create" } } });
    const byAccount = Object.fromEntries(requested.map((r) => [r.accountId, r.dateFrom]));
    expect(byAccount["ext-1"]).toBe(new Date(T0 - 5 * DAY).toISOString().slice(0, 10));
    expect(byAccount["ext-2"]).toBe(new Date(T0 + 2 * DAY - 90 * DAY).toISOString().slice(0, 10));
    expect(store.has("enable-banking-windows")).toBe(true);
  });
  it("never asks for more than 90 days, even when the account's own last sync is old", async () => {
    const { deps, store, requested } = makeDeps([]);
    store.set("enable-banking", { sessionId: "s", accounts: ["ext-old"], aspspName: "SEB", aspspCountry: "SE", connectedAt: new Date(T0).toISOString() });
    // The account last synced 200 days ago. The fetch must still start 90 days back, not 205.
    store.set("enable-banking-windows", { "ext-old": new Date(T0 - 200 * DAY).toISOString() });

    await sync(deps, { choices: { "ext-old": { mode: "create" } } });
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
