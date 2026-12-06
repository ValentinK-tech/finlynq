import { describe, expect, it, vi } from "vitest";

// The orchestrator's module-level imports reach the database and the staging
// pipeline. These tests inject fakes for all of it, so the imports are stubbed.
vi.mock("@/db", () => ({ db: {}, schema: {} }));
vi.mock("@/lib/crypto/envelope", () => ({ tryDecryptField: () => null }));
vi.mock("@/lib/crypto/encrypted-columns", () => ({ buildNameFields: () => ({}) }));
vi.mock("@/lib/queries", () => ({ createAccount: async () => ({ id: 0 }) }));
vi.mock("@/lib/import/stage-statement-file", () => ({ writeStagedImport: async () => ({}) }));
vi.mock("@/lib/import/advance-by-mode", () => ({ advanceStagedImportByMode: async () => ({}) }));
vi.mock("@/lib/external-import/credentials", () => ({
  loadConnectorCredentials: async () => null,
  saveConnectorCredentials: async () => {},
  deleteConnectorCredentials: async () => {},
}));

import {
  completeConsent,
  CONSENT_TTL_MS,
  disconnect,
  EnableBankingFlowError,
  getStatus,
  startConsent,
  sync,
  type EnableBankingDeps,
  type LedgerAccount,
} from "@/lib/external-import/enable-banking-orchestrator";

// ─── Fakes ──────────────────────────────────────────────────────────────────

function fakeVault() {
  const store = new Map<string, unknown>();
  return {
    store,
    async get<T>(slot: string) {
      return store.has(slot) ? (structuredClone(store.get(slot)) as T) : null;
    },
    async put(slot: string, value: unknown) {
      store.set(slot, structuredClone(value));
    },
    async del(slot: string) {
      store.delete(slot);
    },
  };
}

function fakeApi(opts: {
  pages?: Record<string, Array<Array<Record<string, unknown>>>>;
  fail?: Record<string, { httpStatus: number } | Error>;
}) {
  const consent: { state?: string } = {};
  const calls: Array<{ accountId: string; dateFrom?: string }> = [];
  return {
    consent,
    calls,
    api: {
      async startAuthorization(o: { state: string }) {
        consent.state = o.state;
        return { url: "https://bank.example/consent" };
      },
      async createSession(code: string) {
        return { session_id: `sess-${code}`, accounts: ["ext-1", "ext-2"] };
      },
      async getBalances() {
        return [{ balance_amount: { currency: "EUR" } }];
      },
      async *iterateTransactions(accountId: string, o: { dateFrom?: string }) {
        calls.push({ accountId, dateFrom: o.dateFrom });
        const err = opts.fail?.[accountId];
        if (err) throw err;
        for (const page of opts.pages?.[accountId] ?? []) {
          yield page as never;
        }
      },
    },
  };
}

function fakeLedger(accounts: LedgerAccount[] = []) {
  const list = [...accounts];
  const staged: Array<{ accountId: number; rows: number; mode: string }> = [];
  const created: Array<{ name: string; currency: string }> = [];
  return {
    staged,
    created,
    ledger: {
      async listAccounts() {
        return [...list];
      },
      async createAccount(name: string, currency: string) {
        const id = 100 + created.length;
        created.push({ name, currency });
        list.push({ id, name, currency, mode: "manual" });
        return id;
      },
      async stage(input: { accountId: number; rows: unknown[]; mode: string }) {
        staged.push({ accountId: input.accountId, rows: input.rows.length, mode: input.mode });
        return { stagedImportId: `imp-${staged.length}`, newCount: input.rows.length, duplicateCount: 0 };
      },
    },
  };
}

function bankTx(ref: string, amount: string, indicator: "CRDT" | "DBIT" = "DBIT") {
  return {
    entry_reference: ref,
    transaction_amount: { currency: "EUR", amount },
    credit_debit_indicator: indicator,
    status: "BOOK",
    booking_date: "2026-03-10",
    creditor: { name: "Shop" },
  };
}

function makeDeps(opts: {
  now: () => number;
  pages?: Record<string, Array<Array<Record<string, unknown>>>>;
  fail?: Record<string, { httpStatus: number } | Error>;
  accounts?: LedgerAccount[];
}) {
  const vault = fakeVault();
  const api = fakeApi(opts);
  const led = fakeLedger(opts.accounts);
  const deps: EnableBankingDeps = {
    vault,
    api: api.api as unknown as EnableBankingDeps["api"],
    ledger: led.ledger as unknown as EnableBankingDeps["ledger"],
    now: opts.now,
    defaultCurrency: "EUR",
  };
  return { deps, vault, api, led };
}

const T0 = Date.parse("2026-03-15T12:00:00Z");

// ─── Consent ────────────────────────────────────────────────────────────────

describe("consent", () => {
  it("stores a one-time state, passes it to the bank, and completes on a matching callback", async () => {
    const { deps, vault, api } = makeDeps({ now: () => T0 });
    const { url } = await startConsent(deps, {
      aspspName: "Nordea",
      aspspCountry: "FI",
      redirectUrl: "https://finlynq.example/cb",
    });
    expect(url).toBe("https://bank.example/consent");
    const pending = vault.store.get("enable-banking-consent") as { state: string };
    expect(pending.state).toBe(api.consent.state);
    expect(pending.state.length).toBeGreaterThanOrEqual(40);

    const res = await completeConsent(deps, { code: "abc", state: pending.state });
    expect(res.accounts).toEqual(["ext-1", "ext-2"]);
    expect(await getStatus(deps)).toMatchObject({ connected: true, accountCount: 2, aspspName: "Nordea" });
    // The pending consent is gone, so the same callback cannot complete twice.
    expect(vault.store.has("enable-banking-consent")).toBe(false);
  });

  it("rejects a callback whose state does not match and burns the pending consent", async () => {
    const { deps, vault } = makeDeps({ now: () => T0 });
    await startConsent(deps, { aspspName: "Nordea", aspspCountry: "FI", redirectUrl: "https://x/cb" });
    await expect(completeConsent(deps, { code: "abc", state: "forged" })).rejects.toBeInstanceOf(EnableBankingFlowError);
    expect(vault.store.has("enable-banking")).toBe(false);
    expect(vault.store.has("enable-banking-consent")).toBe(false);
  });

  it("rejects a callback that arrives after the consent window", async () => {
    let now = T0;
    const { deps } = makeDeps({ now: () => now });
    await startConsent(deps, { aspspName: "Nordea", aspspCountry: "FI", redirectUrl: "https://x/cb" });
    const pending = (deps.vault as unknown as ReturnType<typeof fakeVault>).store.get("enable-banking-consent") as { state: string };
    now = T0 + CONSENT_TTL_MS + 1;
    await expect(completeConsent(deps, { code: "abc", state: pending.state })).rejects.toThrow(/took too long/);
  });

  it("rejects a callback with nothing pending", async () => {
    const { deps } = makeDeps({ now: () => T0 });
    await expect(completeConsent(deps, { code: "abc", state: "x" })).rejects.toThrow(/No bank connection/);
  });
});

// ─── Sync ───────────────────────────────────────────────────────────────────

async function connected(extra: Partial<Parameters<typeof makeDeps>[0]> = {}) {
  const env = makeDeps({ now: () => T0, ...extra });
  await startConsent(env.deps, { aspspName: "Nordea", aspspCountry: "FI", redirectUrl: "https://x/cb" });
  const pending = env.vault.store.get("enable-banking-consent") as { state: string };
  await completeConsent(env.deps, { code: "c1", state: pending.state });
  return env;
}

describe("sync", () => {
  it("stages a mapped account's booked rows and reads 90 days back on the first sync", async () => {
    const { deps, api, led } = await connected({
      accounts: [{ id: 7, name: "Nordea Main", currency: "EUR", mode: "auto" }],
      pages: { "ext-1": [[bankTx("a", "12.50")]] },
    });
    const result = await sync(deps, { choices: { "ext-1": { mode: "existing", accountId: 7 } } });
    expect(result.staged).toEqual([
      expect.objectContaining({ accountId: 7, newCount: 1, pendingCount: 0 }),
    ]);
    expect(led.staged).toEqual([{ accountId: 7, rows: 1, mode: "auto" }]);
    expect(api.calls[0].dateFrom).toBe("2025-12-15");
  });

  it("overlaps the last sync by five days on later syncs", async () => {
    // Both bank accounts are mapped, so the first sync completes and sets the window.
    const env = await connected({
      accounts: [
        { id: 7, name: "Nordea Main", currency: "EUR", mode: "manual" },
        { id: 8, name: "Nordea Savings", currency: "EUR", mode: "manual" },
      ],
      pages: { "ext-1": [[bankTx("a", "1")]] },
    });
    await sync(env.deps, {
      choices: { "ext-1": { mode: "existing", accountId: 7 }, "ext-2": { mode: "existing", accountId: 8 } },
    });
    const later: EnableBankingDeps = { ...env.deps, now: () => T0 + 2 * 24 * 60 * 60 * 1000 };
    await sync(later, { choices: {} });
    // Calls 0 and 1 are the first sync (one per bank account); call 2 is the later sync.
    expect(env.api.calls[2].dateFrom).toBe("2026-03-10");
  });

  it("reports an account with no mapping and no choice as unmapped, without staging it", async () => {
    const { deps, led } = await connected({
      accounts: [{ id: 7, name: "Nordea Main", currency: "EUR", mode: "manual" }],
      pages: { "ext-1": [[bankTx("a", "1")]], "ext-2": [[bankTx("b", "2")]] },
    });
    const result = await sync(deps, { choices: { "ext-1": { mode: "existing", accountId: 7 } } });
    expect(result.unmapped.map((u) => u.externalId)).toEqual(["ext-2"]);
    expect(result.unmapped[0].label).toMatch(/account 2$/);
    expect(led.staged.map((s) => s.accountId)).toEqual([7]);
  });

  it("creates a ledger account for a create choice, named after the bank, and maps it", async () => {
    const { deps, led, vault } = await connected({
      pages: { "ext-1": [[bankTx("a", "1")]] },
    });
    const result = await sync(deps, { choices: { "ext-1": { mode: "create" } } });
    expect(led.created).toEqual([{ name: "Nordea 1", currency: "EUR" }]);
    expect(result.staged[0].accountId).toBe(100);
    expect(vault.store.get("enable-banking-accounts")).toEqual({ "ext-1": 100 });
  });

  it("isolates a failing account: its error is generic and the other account still stages", async () => {
    const { deps, led } = await connected({
      accounts: [
        { id: 7, name: "A", currency: "EUR", mode: "manual" },
        { id: 8, name: "B", currency: "EUR", mode: "manual" },
      ],
      pages: { "ext-2": [[bankTx("b", "2")]] },
      fail: { "ext-1": new Error("db timeout") },
    });
    const result = await sync(deps, {
      choices: { "ext-1": { mode: "existing", accountId: 7 }, "ext-2": { mode: "existing", accountId: 8 } },
    });
    expect(result.errors).toEqual(["An account could not be synced. See the server log."]);
    expect(led.staged.map((s) => s.accountId)).toEqual([8]);
  });

  it("marks the connection for reconnect when the bank rejects the session", async () => {
    const env = await connected({
      accounts: [{ id: 7, name: "A", currency: "EUR", mode: "manual" }],
      fail: { "ext-1": { httpStatus: 401 } },
    });
    await expect(
      sync(env.deps, { choices: { "ext-1": { mode: "existing", accountId: 7 } } }),
    ).rejects.toMatchObject({ needsReconnect: true });
    expect(await getStatus(env.deps)).toMatchObject({ connected: true, needsReconnect: true });
  });

  it("refuses to sync when nothing is connected", async () => {
    const { deps } = makeDeps({ now: () => T0 });
    await expect(sync(deps)).rejects.toThrow(/Connect a bank first/);
  });
});

describe("disconnect", () => {
  it("removes the session, the account map and any pending consent", async () => {
    const env = await connected({ accounts: [{ id: 7, name: "A", currency: "EUR", mode: "manual" }] });
    await disconnect(env.deps);
    expect(await getStatus(env.deps)).toEqual({ connected: false, needsReconnect: false, accountCount: 0 });
  });
});
