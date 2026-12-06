// Enable Banking live feed for European banks (PSD2), self-hosted, personal use.
// Design: docs/enable-banking-plan.md.
//
// The bank-facing calls (client), the encrypted per-user storage (vault) and the
// ledger writes (ledger) are injected, so the consent and sync logic is unit
// tested with fakes. `createDefaultDeps` wires the real implementations.
//
// Consent is a redirect flow. startConsent stores a one-time `state` (CSRF
// token), the user authorizes at the bank, and completeConsent checks the
// callback's state before exchanging the code for a session.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { enableBanking, type RawTransaction } from "@finlynq/import-connectors";
import { db, schema } from "@/db";
import { tryDecryptField } from "@/lib/crypto/envelope";
import { buildNameFields } from "@/lib/crypto/encrypted-columns";
import { createAccount } from "@/lib/queries";
import { writeStagedImport } from "@/lib/import/stage-statement-file";
import { advanceStagedImportByMode } from "@/lib/import/advance-by-mode";
import {
  loadConnectorCredentials,
  saveConnectorCredentials,
  deleteConnectorCredentials,
} from "./credentials";
import {
  createDbOperatorConfigStore,
  loadBankCredentials,
  OperatorConfigError,
} from "./enable-banking-config";

export const CONNECTOR_SESSION = "enable-banking";
export const CONNECTOR_CONSENT = "enable-banking-consent";
export const CONNECTOR_ACCOUNT_MAP = "enable-banking-accounts";
/** Per bank account: when it last synced successfully (ISO time). Missing = not synced yet. */
export const CONNECTOR_WINDOWS = "enable-banking-windows";

/** A consent must be completed within this window. */
export const CONSENT_TTL_MS = 10 * 60 * 1000;
/** Consent asked from the bank. The bank may shorten it to its own maximum. */
const CONSENT_VALIDITY_DAYS = 180;
/** First sync reads this far back; later syncs overlap the last sync by a few days. */
const FIRST_SYNC_DAYS = 90;
const OVERLAP_DAYS = 5;

const DAY_MS = 24 * 60 * 60 * 1000;

export class EnableBankingFlowError extends Error {
  constructor(
    message: string,
    /** True when the user must connect the bank again (consent expired or revoked). */
    public needsReconnect = false,
  ) {
    super(message);
    this.name = "EnableBankingFlowError";
  }
}

// ─── Stored shapes (JSON, encrypted under the user's DEK) ───────────────────

export interface PendingConsent {
  state: string;
  aspspName: string;
  aspspCountry: string;
  createdAt: number;
}

export interface StoredSession {
  sessionId: string;
  accounts: string[];
  aspspName: string;
  aspspCountry: string;
  connectedAt: string;
  lastSyncAt?: string;
  /** Set when the bank rejected the session. Cleared by a new connection. */
  needsReconnect?: boolean;
}

export type AccountChoice = { mode: "existing"; accountId: number } | { mode: "create" };

// ─── Injected dependencies ──────────────────────────────────────────────────

/** Encrypted per-user JSON storage. */
export interface EnableBankingVault {
  get<T>(slot: string): Promise<T | null>;
  put(slot: string, value: unknown): Promise<void>;
  del(slot: string): Promise<void>;
}

/** The subset of the Enable Banking client the flow uses. */
export interface EnableBankingApi {
  startAuthorization(opts: {
    aspspName: string;
    aspspCountry: string;
    redirectUrl: string;
    state: string;
    validUntil: Date;
  }): Promise<{ url: string }>;
  createSession(code: string): Promise<{ session_id: string; accounts: string[] }>;
  getBalances(accountId: string): Promise<Array<{ balance_amount: { currency: string } }>>;
  iterateTransactions(
    accountId: string,
    opts: { dateFrom?: string },
  ): AsyncIterable<enableBanking.EnableBankingTransaction[]>;
}

export interface LedgerAccount {
  id: number;
  name: string;
  currency: string;
  mode: string;
}

/** Writes to the user's ledger. The default implementation lives in this file. */
export interface EnableBankingLedger {
  listAccounts(): Promise<LedgerAccount[]>;
  createAccount(name: string, currency: string): Promise<number>;
  /** Stages rows for one account and advances them by the account's mode. */
  stage(input: {
    accountId: number;
    accountName: string;
    currency: string;
    mode: string;
    fileName: string;
    rows: RawTransaction[];
  }): Promise<{ stagedImportId: string; newCount: number; duplicateCount: number }>;
}

export interface EnableBankingDeps {
  vault: EnableBankingVault;
  api: EnableBankingApi;
  ledger: EnableBankingLedger;
  /** Clock for tests. */
  now?: () => number;
  /** Used when a transaction has no currency. */
  defaultCurrency?: string;
}

// ─── Consent ────────────────────────────────────────────────────────────────

export async function startConsent(
  deps: EnableBankingDeps,
  input: { aspspName: string; aspspCountry: string; redirectUrl: string },
): Promise<{ url: string }> {
  const now = deps.now?.() ?? Date.now();
  const state = randomBytes(32).toString("base64url");
  const pending: PendingConsent = {
    state,
    aspspName: input.aspspName,
    aspspCountry: input.aspspCountry,
    createdAt: now,
  };
  await deps.vault.put(CONNECTOR_CONSENT, pending);
  const { url } = await deps.api.startAuthorization({
    aspspName: input.aspspName,
    aspspCountry: input.aspspCountry,
    redirectUrl: input.redirectUrl,
    state,
    validUntil: new Date(now + CONSENT_VALIDITY_DAYS * DAY_MS),
  });
  return { url };
}

/**
 * Called by the redirect callback. The pending consent is removed before the
 * exchange, so a replayed callback cannot complete twice.
 */
export async function completeConsent(
  deps: EnableBankingDeps,
  input: { code: string; state: string },
): Promise<{ accounts: string[] }> {
  const pending = await deps.vault.get<PendingConsent>(CONNECTOR_CONSENT);
  await deps.vault.del(CONNECTOR_CONSENT);
  if (!pending) throw new EnableBankingFlowError("No bank connection is waiting for this callback.");

  const now = deps.now?.() ?? Date.now();
  if (now - pending.createdAt > CONSENT_TTL_MS) {
    throw new EnableBankingFlowError("The bank connection took too long. Start it again.");
  }
  if (!sameSecret(pending.state, input.state)) {
    throw new EnableBankingFlowError("The bank connection could not be verified. Start it again.");
  }

  const session = await deps.api.createSession(input.code);
  const stored: StoredSession = {
    sessionId: session.session_id,
    accounts: session.accounts,
    aspspName: pending.aspspName,
    aspspCountry: pending.aspspCountry,
    connectedAt: new Date(now).toISOString(),
  };
  await deps.vault.put(CONNECTOR_SESSION, stored);
  return { accounts: session.accounts };
}

function sameSecret(expected: string, given: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ─── Status and disconnect ──────────────────────────────────────────────────

export interface EnableBankingStatus {
  connected: boolean;
  needsReconnect: boolean;
  aspspName?: string;
  accountCount: number;
  lastSyncAt?: string;
}

export async function getStatus(deps: EnableBankingDeps): Promise<EnableBankingStatus> {
  const session = await deps.vault.get<StoredSession>(CONNECTOR_SESSION);
  if (!session) return { connected: false, needsReconnect: false, accountCount: 0 };
  return {
    connected: true,
    needsReconnect: session.needsReconnect === true,
    aspspName: session.aspspName,
    accountCount: session.accounts.length,
    lastSyncAt: session.lastSyncAt,
  };
}

export async function disconnect(deps: EnableBankingDeps): Promise<void> {
  await deps.vault.del(CONNECTOR_SESSION);
  await deps.vault.del(CONNECTOR_ACCOUNT_MAP);
  await deps.vault.del(CONNECTOR_WINDOWS);
  await deps.vault.del(CONNECTOR_CONSENT);
}

// ─── Sync ───────────────────────────────────────────────────────────────────

export interface EnableBankingSyncResult {
  staged: Array<{
    accountId: number;
    accountName: string;
    stagedImportId: string;
    newCount: number;
    duplicateCount: number;
    pendingCount: number;
  }>;
  /** Bank accounts with no mapping and no choice yet. The user picks one in the UI. */
  unmapped: Array<{ externalId: string; label: string }>;
  /** The user's Finlynq accounts, so the UI can offer a link for each unmapped bank account. */
  existingAccounts: Array<{ id: number; name: string; currency: string }>;
  /** Per-account problems. Counts and generic text only, no bank or account names. */
  errors: string[];
}

export async function sync(
  deps: EnableBankingDeps,
  opts: { choices?: Record<string, AccountChoice>; fullHistory?: boolean } = {},
): Promise<EnableBankingSyncResult> {
  const session = await deps.vault.get<StoredSession>(CONNECTOR_SESSION);
  if (!session) throw new EnableBankingFlowError("Connect a bank first.");

  const now = deps.now?.() ?? Date.now();
  // Each bank account keeps its own window: the time of its last successful sync. An account
  // with no window yet (never synced, or just linked) asks for FIRST_SYNC_DAYS. A full-history
  // sync asks for that too. No window reaches back further than FIRST_SYNC_DAYS.
  const firstSyncFrom = now - FIRST_SYNC_DAYS * DAY_MS;
  const windows = (await deps.vault.get<Record<string, string>>(CONNECTOR_WINDOWS)) ?? {};
  let windowsChanged = false;
  const mapping = (await deps.vault.get<Record<string, number>>(CONNECTOR_ACCOUNT_MAP)) ?? {};
  const choices = opts.choices ?? {};
  const ledgerAccounts = await deps.ledger.listAccounts();
  const byId = new Map(ledgerAccounts.map((a) => [a.id, a]));
  const result: EnableBankingSyncResult = { staged: [], unmapped: [], existingAccounts: [], errors: [] };
  let mappingChanged = false;

  for (const [index, externalId] of session.accounts.entries()) {
    try {
      // Resolve the Finlynq account: a saved mapping, then the user's choice.
      let target = mapping[externalId] !== undefined ? byId.get(mapping[externalId]) : undefined;
      if (!target) {
        const choice = choices[externalId];
        if (choice?.mode === "existing") target = byId.get(choice.accountId);
        if (choice?.mode === "create") {
          const currency = await currencyOf(deps, externalId, deps.defaultCurrency ?? "EUR");
          const name = uniqueAccountName(
            `${session.aspspName} ${index + 1}`,
            [...byId.values()].map((a) => a.name),
          );
          const id = await deps.ledger.createAccount(name, currency);
          target = { id, name, currency, mode: "manual" };
          byId.set(id, target);
        }
      }
      if (!target) {
        result.unmapped.push({ externalId, label: `${session.aspspName} account ${index + 1}` });
        continue;
      }
      if (mapping[externalId] !== target.id) {
        mapping[externalId] = target.id;
        mappingChanged = true;
      }

      const since = windows[externalId];
      const dateFrom = isoDate(
        since && !opts.fullHistory
          ? Math.max(Date.parse(since) - OVERLAP_DAYS * DAY_MS, firstSyncFrom)
          : firstSyncFrom,
      );
      const txs: enableBanking.EnableBankingTransaction[] = [];
      for await (const page of deps.api.iterateTransactions(externalId, { dateFrom })) {
        txs.push(...page);
      }
      const transformed = enableBanking.enableBankingTransactionsToRaw(txs, {
        accountName: target.name,
        defaultCurrency: target.currency,
      });
      // Counts only (no names or amounts): shows what the bank returned for the window.
      console.info(
        `[enable-banking] account ${index + 1}: fetched ${txs.length} since ${dateFrom}, ${transformed.rows.length} booked, ${transformed.pending.length} pending`,
      );
      if (transformed.rows.length === 0) {
        result.staged.push({
          accountId: target.id,
          accountName: target.name,
          stagedImportId: "",
          newCount: 0,
          duplicateCount: 0,
          pendingCount: transformed.pending.length,
        });
        windows[externalId] = new Date(now).toISOString();
        windowsChanged = true;
        continue;
      }
      const staged = await deps.ledger.stage({
        accountId: target.id,
        accountName: target.name,
        currency: target.currency,
        mode: target.mode,
        fileName: `${session.aspspName} — ${target.name}`,
        rows: transformed.rows,
      });
      result.staged.push({
        accountId: target.id,
        accountName: target.name,
        ...staged,
        pendingCount: transformed.pending.length,
      });
      windows[externalId] = new Date(now).toISOString();
      windowsChanged = true;
    } catch (err) {
      if (isReconnectError(err)) {
        // Keep the mapping of accounts created or linked earlier in this run, or the
        // next sync after reconnecting offers to create them again.
        if (mappingChanged) await deps.vault.put(CONNECTOR_ACCOUNT_MAP, mapping);
        if (windowsChanged) await deps.vault.put(CONNECTOR_WINDOWS, windows);
        await deps.vault.put(CONNECTOR_SESSION, { ...session, needsReconnect: true });
        throw new EnableBankingFlowError(
          "Your bank connection has expired. Connect the bank again.",
          true,
        );
      }
      // One account's failure must not stop the others. The full error goes to the
      // server log, which must not contain account names (they are encrypted).
      console.warn("[enable-banking] an account failed to sync:", err);
      result.errors.push("An account could not be synced. See the server log.");
    }
  }

  if (mappingChanged) await deps.vault.put(CONNECTOR_ACCOUNT_MAP, mapping);
  if (windowsChanged) await deps.vault.put(CONNECTOR_WINDOWS, windows);
  // The connection's last sync time is for display only: it is set when no account failed.
  // Each account's own window (above) decides what the next sync asks for.
  if (result.errors.length === 0) {
    await deps.vault.put(CONNECTOR_SESSION, { ...session, lastSyncAt: new Date(now).toISOString() });
  }
  result.existingAccounts = ledgerAccounts.map((a) => ({ id: a.id, name: a.name, currency: a.currency }));
  return result;
}

/**
 * Account names must be unique per user. When the bank's default name is taken,
 * add a number, so "SEB 1" becomes "SEB 1 (2)".
 */
export function uniqueAccountName(base: string, taken: string[]): string {
  const used = new Set(taken.map((name) => name.trim().toLowerCase()));
  if (!used.has(base.trim().toLowerCase())) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base} (${n})`;
    if (!used.has(candidate.trim().toLowerCase())) return candidate;
  }
}

async function currencyOf(deps: EnableBankingDeps, externalId: string, fallback: string): Promise<string> {
  try {
    const balances = await deps.api.getBalances(externalId);
    return balances[0]?.balance_amount?.currency || fallback;
  } catch {
    return fallback;
  }
}

function isReconnectError(err: unknown): boolean {
  // The API answers 401/403 for a bad or revoked consent and 404 for a session that
  // no longer exists. Other statuses are transient.
  const status = (err as { httpStatus?: number })?.httpStatus;
  return status === 401 || status === 403 || status === 404;
}

function isoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

// ─── Default dependencies (real storage, real API, real ledger) ─────────────

/** Encrypted JSON storage. The credentials store holds string maps, so each value is one JSON string. */
export function createVault(userId: string, dek: Buffer): EnableBankingVault {
  return {
    async get<T>(slot: string): Promise<T | null> {
      const stored = await loadConnectorCredentials<{ json?: string }>(userId, slot, dek);
      if (!stored?.json) return null;
      try {
        return JSON.parse(stored.json) as T;
      } catch {
        return null;
      }
    },
    put: (slot, value) => saveConnectorCredentials(userId, slot, dek, { json: JSON.stringify(value) }),
    del: (slot) => deleteConnectorCredentials(userId, slot),
  };
}

// ─── Default ledger (real database writes) ──────────────────────────────────

export function createDefaultLedger(userId: string, dek: Buffer): EnableBankingLedger {
  return {
    async listAccounts() {
      const rows = await db
        .select({
          id: schema.accounts.id,
          nameCt: schema.accounts.nameCt,
          currency: schema.accounts.currency,
          mode: schema.accounts.mode,
        })
        .from(schema.accounts)
        .where(eq(schema.accounts.userId, userId))
        .all();
      const out: LedgerAccount[] = [];
      for (const a of rows) {
        const name = a.nameCt ? tryDecryptField(dek, a.nameCt, "accounts.name_ct") : null;
        if (!name) continue;
        out.push({ id: a.id, name, currency: a.currency, mode: a.mode ?? "manual" });
      }
      return out;
    },

    async createAccount(name, currency) {
      const enc = buildNameFields(dek, { name });
      const created = await createAccount(userId, {
        type: "A",
        group: "",
        currency,
        isInvestment: false,
        ...enc,
      } as Parameters<typeof createAccount>[1]);
      return created.id;
    },

    async stage(input) {
      // Same path as the SimpleFIN connector: stage with source 'connector', then
      // advance by the account's mode. A value of 'enable-banking' tags the rows.
      const parseResult = {
        rows: input.rows,
        errors: [],
        format: "csv",
        anchors: [],
      } as unknown as Parameters<typeof writeStagedImport>[0];
      const result = await writeStagedImport(parseResult, {
        userId,
        dek,
        accountId: input.accountId,
        fileName: input.fileName,
        knobs: {
          skipHeaderRows: 0,
          skipFooterRows: 0,
          dateFormatOverride: null,
          defaultCurrency: input.currency,
        },
        boundAccountCurrency: input.currency,
        source: "connector",
        fileFormatOverride: "enable-banking",
        fuzzyDedupWindowDays: 3,
      } as unknown as Parameters<typeof writeStagedImport>[1]);
      await advanceStagedImportByMode({
        userId,
        dek,
        stagedImportId: result.stagedImportId,
        accountId: input.accountId,
        mode: input.mode as Parameters<typeof advanceStagedImportByMode>[0]["mode"],
      });
      return {
        stagedImportId: result.stagedImportId,
        newCount: result.newCount,
        duplicateCount: result.duplicateCount,
      };
    },
  };
}

// ─── Default API client (configured from the server environment) ────────────

/**
 * Builds the bank-facing client from the operator's application settings.
 * EB_APPLICATION_ID is the application id; the RSA private key is read from
 * EB_PRIVATE_KEY (PEM text) or EB_PRIVATE_KEY_PATH (a file). The key stays on
 * the server and never reaches the client or the logs.
 */
const NOT_CONFIGURED =
  "Enable Banking is not configured on this server. Set EB_APPLICATION_ID and EB_PRIVATE_KEY_PATH in the server environment, or on a self-hosted install with PF_SELF_HOSTED=true add the key under Settings → Bank feeds.";

/**
 * Builds the bank client from the environment or the stored, encrypted key. It is
 * built on every call, so a key saved in Settings applies at once and nothing
 * stale is cached. The key is never logged.
 */
async function createDefaultClient(env: NodeJS.ProcessEnv = process.env): Promise<enableBanking.EnableBankingClient> {
  let credentials: Awaited<ReturnType<typeof loadBankCredentials>>;
  try {
    credentials = await loadBankCredentials(createDbOperatorConfigStore(), env);
  } catch (err) {
    if (err instanceof OperatorConfigError) throw new EnableBankingFlowError(err.message);
    throw err;
  }
  if (!credentials) throw new EnableBankingFlowError(NOT_CONFIGURED);
  return new enableBanking.EnableBankingClient({
    applicationId: credentials.applicationId,
    privateKeyPem: credentials.privateKeyPem,
  });
}

/** Banks Enable Banking offers in one country (ISO 3166-1 alpha-2). Names only, for the picker. */
export async function listBanks(
  country: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Array<{ name: string; country: string }>> {
  const aspsps = await (await createDefaultClient(env)).listAspsps(country);
  return aspsps.map((a) => ({ name: a.name, country: a.country ?? country }));
}

/** The dependencies the routes use: real storage, real client, real ledger. */
export function createDefaultDeps(userId: string, dek: Buffer): EnableBankingDeps {
  return {
    vault: createVault(userId, dek),
    api: lazyDefaultApi(),
    ledger: createDefaultLedger(userId, dek),
  };
}

/**
 * The bank client is built on first use. Status and disconnect never call the
 * bank, so they must work on a server where Enable Banking is not configured.
 * A bank call on such a server still fails with the configuration error.
 */
function lazyDefaultApi(): EnableBankingApi {
  // async so a configuration error is a rejected promise, like any other bank failure.
  return {
    startAuthorization: async (opts) => (await createDefaultClient()).startAuthorization(opts),
    createSession: async (code) => (await createDefaultClient()).createSession(code),
    getBalances: async (accountId) => (await createDefaultClient()).getBalances(accountId),
    iterateTransactions: (accountId, opts) =>
      // Lazy generator: a configuration error surfaces on the first page request.
      (async function* () {
        yield* (await createDefaultClient()).iterateTransactions(accountId, opts);
      })(),
  };
}
