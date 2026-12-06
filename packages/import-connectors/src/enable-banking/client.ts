// Enable Banking API client. Docs: https://enablebanking.com/docs/api/reference
//
// Flow (one bank consent per user, then reads):
//   1. startAuthorization(...)  POST /auth      -> { url }: send the user to the bank.
//   2. the bank redirects back to our redirect URL with ?code=...&state=...
//   3. createSession(code)      POST /sessions  -> { session_id, accounts }
//   4. getTransactions / getBalances per account (GET /accounts/{id}/...).
//
// Every request carries a short-lived JWT signed with the application's RSA key
// (RS256, kid = application id). The private key never leaves the server: this
// module only takes it as an argument. Uses only globals (fetch, node:crypto), so
// it adds no dependency, matching the SimpleFIN client.

import { createSign } from "node:crypto";

export const ENABLE_BANKING_BASE_URL = "https://api.enablebanking.com";

const DEFAULT_TIMEOUT_MS = 60_000;
/** The API accepts a JWT lifetime of at most 24 hours. We mint one per request. */
const JWT_TTL_SECONDS = 300;

export class EnableBankingApiError extends Error {
  constructor(
    message: string,
    public httpStatus: number,
  ) {
    super(message);
    this.name = "EnableBankingApiError";
  }
}

type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * The session lists each account as an object carrying its `uid`. Plain id strings are
 * accepted too. Anything else is refused here, so a bad id never reaches a later request.
 */
function accountIds(raw: unknown[]): string[] {
  return raw.map((account) => {
    if (typeof account === "string" && account) return account;
    if (account && typeof account === "object") {
      const uid = (account as { uid?: unknown }).uid;
      if (typeof uid === "string" && uid) return uid;
    }
    throw new Error("Enable Banking returned an account without an id.");
  });
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=+$/, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

/**
 * Sign an Enable Banking JWT (RS256). Exported for tests; the client calls it
 * for every request.
 */
export function signEnableBankingJwt(opts: {
  applicationId: string;
  privateKeyPem: string;
  nowSeconds?: number;
  ttlSeconds?: number;
}): string {
  const iat = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
  const header = { typ: "JWT", alg: "RS256", kid: opts.applicationId };
  const payload = {
    iss: "enablebanking.com",
    aud: "api.enablebanking.com",
    iat,
    exp: iat + (opts.ttlSeconds ?? JWT_TTL_SECONDS),
  };
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  const signature = createSign("RSA-SHA256").update(signingInput).sign(opts.privateKeyPem);
  return `${signingInput}.${base64url(signature)}`;
}

export interface EnableBankingAspsp {
  name: string;
  country: string;
  maximum_consent_validity?: number;
  [key: string]: unknown;
}

export interface StartAuthorizationOptions {
  aspspName: string;
  aspspCountry: string;
  redirectUrl: string;
  /** Opaque value we send and get back on the redirect. Used to match the callback. */
  state: string;
  /** Consent end, as a Date. The bank may shorten it to its own maximum. */
  validUntil: Date;
  psuType?: "personal" | "business";
  /** The end user's IP and user agent, forwarded to the bank when present. */
  psuIpAddress?: string;
  psuUserAgent?: string;
}

export interface EnableBankingSession {
  session_id: string;
  /** Account ids (UUIDs) accessible in this session, used in /accounts/{id}/... paths. */
  accounts: string[];
  [key: string]: unknown;
}

export interface EnableBankingAmount {
  currency: string;
  amount: string;
}

export interface EnableBankingTransaction {
  entry_reference?: string;
  transaction_id?: string;
  transaction_amount: EnableBankingAmount;
  credit_debit_indicator: "CRDT" | "DBIT";
  /** BOOK (booked), PDNG (pending), HOLD. */
  status: string;
  booking_date?: string;
  value_date?: string;
  transaction_date?: string;
  creditor?: { name?: string };
  debtor?: { name?: string };
  remittance_information?: string[];
  bank_transaction_code?: { description?: string };
  merchant_category_code?: string;
  [key: string]: unknown;
}

export interface EnableBankingBalance {
  name?: string;
  balance_amount: EnableBankingAmount;
  balance_type: string;
  reference_date?: string;
  [key: string]: unknown;
}

export interface TransactionsPage {
  transactions: EnableBankingTransaction[];
  continuation_key?: string | null;
}

export interface EnableBankingClientOptions {
  applicationId: string;
  privateKeyPem: string;
  baseUrl?: string;
  fetchImpl?: FetchImpl;
  timeoutMs?: number;
  /** Clock for tests. Defaults to Date.now. */
  now?: () => number;
}

export class EnableBankingClient {
  private readonly applicationId: string;
  private readonly privateKeyPem: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchImpl;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(opts: EnableBankingClientOptions) {
    this.applicationId = opts.applicationId;
    this.privateKeyPem = opts.privateKeyPem;
    this.baseUrl = (opts.baseUrl ?? ENABLE_BANKING_BASE_URL).replace(/\/+$/, "");
    this.fetchImpl = opts.fetchImpl ?? (fetch as unknown as FetchImpl);
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.now = opts.now ?? Date.now;
  }

  /** GET /aspsps: the banks available for a country. */
  async listAspsps(country?: string): Promise<EnableBankingAspsp[]> {
    const qs = country ? `?country=${encodeURIComponent(country)}` : "";
    const body = await this.request<{ aspsps: EnableBankingAspsp[] }>("GET", `/aspsps${qs}`);
    return body.aspsps;
  }

  /** POST /auth: returns the URL to send the user to for bank consent. */
  async startAuthorization(opts: StartAuthorizationOptions): Promise<{ url: string }> {
    const body = {
      access: { valid_until: opts.validUntil.toISOString() },
      aspsp: { name: opts.aspspName, country: opts.aspspCountry },
      state: opts.state,
      redirect_url: opts.redirectUrl,
      psu_type: opts.psuType ?? "personal",
    };
    const res = await this.request<{ url?: string }>("POST", "/auth", {
      body,
      psuHeaders: psuHeaders(opts.psuIpAddress, opts.psuUserAgent),
    });
    if (!res.url) throw new EnableBankingApiError("Enable Banking /auth returned no url", 502);
    return { url: res.url };
  }

  /** POST /sessions: exchange the redirect's `code` for a session. */
  async createSession(code: string): Promise<EnableBankingSession> {
    const session = await this.request<{ session_id: string; accounts: unknown[] }>("POST", "/sessions", {
      body: { code },
    });
    return { ...session, accounts: accountIds(session.accounts) };
  }

  /** GET /sessions/{id}: the session's status and accounts. */
  async getSession(sessionId: string): Promise<EnableBankingSession> {
    return this.request<EnableBankingSession>("GET", `/sessions/${encodeURIComponent(sessionId)}`);
  }

  /** GET /accounts/{id}/balances. */
  async getBalances(accountId: string): Promise<EnableBankingBalance[]> {
    const body = await this.request<{ balances: EnableBankingBalance[] }>(
      "GET",
      `/accounts/${encodeURIComponent(accountId)}/balances`,
    );
    return body.balances;
  }

  /**
   * GET /accounts/{id}/transactions, following continuation_key so every page
   * is yielded. `dateFrom` is an ISO date (YYYY-MM-DD).
   */
  async *iterateTransactions(
    accountId: string,
    opts: { dateFrom?: string; dateTo?: string } = {},
  ): AsyncGenerator<EnableBankingTransaction[]> {
    let continuationKey: string | null | undefined;
    do {
      const params = new URLSearchParams();
      if (opts.dateFrom) params.set("date_from", opts.dateFrom);
      if (opts.dateTo) params.set("date_to", opts.dateTo);
      if (continuationKey) params.set("continuation_key", continuationKey);
      const qs = params.toString();
      const page = await this.request<TransactionsPage>(
        "GET",
        `/accounts/${encodeURIComponent(accountId)}/transactions${qs ? `?${qs}` : ""}`,
      );
      yield page.transactions ?? [];
      continuationKey = page.continuation_key ?? null;
    } while (continuationKey);
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    opts: { body?: unknown; psuHeaders?: Record<string, string> } = {},
  ): Promise<T> {
    const jwt = signEnableBankingJwt({
      applicationId: this.applicationId,
      privateKeyPem: this.privateKeyPem,
      nowSeconds: Math.floor(this.now() / 1000),
    });
    const headers: Record<string, string> = {
      Authorization: `Bearer ${jwt}`,
      Accept: "application/json",
      ...(opts.psuHeaders ?? {}),
    };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";

    let res: Response;
    try {
      res = await withTimeout(
        (signal) =>
          this.fetchImpl(`${this.baseUrl}${path}`, {
            method,
            headers,
            body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
            signal,
          }),
        this.timeoutMs,
      );
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new EnableBankingApiError("Enable Banking took too long to respond. Try again.", 504);
      }
      throw err;
    }

    const text = await res.text();
    if (!res.ok) {
      throw new EnableBankingApiError(
        `Enable Banking ${method} ${path.split("?")[0]} failed (HTTP ${res.status})${
          text ? `: ${text.slice(0, 200)}` : ""
        }`,
        res.status,
      );
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new EnableBankingApiError(
        `Enable Banking ${method} ${path.split("?")[0]} returned non-JSON`,
        res.status,
      );
    }
  }
}

function psuHeaders(ip?: string, userAgent?: string): Record<string, string> {
  const h: Record<string, string> = {};
  if (ip) h["psu-ip-address"] = ip;
  if (userAgent) h["psu-user-agent"] = userAgent;
  return h;
}

async function withTimeout(
  run: (signal: AbortSignal) => Promise<Response>,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}
