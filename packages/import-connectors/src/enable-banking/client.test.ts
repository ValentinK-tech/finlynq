import { describe, expect, it } from "vitest";
import { generateKeyPairSync, createVerify } from "node:crypto";
import {
  EnableBankingApiError,
  EnableBankingClient,
  signEnableBankingJwt,
} from "./client";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PRIVATE_PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const PUBLIC_PEM = publicKey.export({ type: "spki", format: "pem" }).toString();
const APP_ID = "11111111-2222-3333-4444-555555555555";

function b64urlDecode(s: string): Buffer {
  return Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(responses: Array<{ status?: number; body: unknown }>) {
  const calls: Call[] = [];
  const impl = async (url: string, init?: RequestInit) => {
    calls.push({ url, init: init ?? {} });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected request ${url}`);
    return new Response(typeof next.body === "string" ? next.body : JSON.stringify(next.body), {
      status: next.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { impl, calls };
}

describe("signEnableBankingJwt", () => {
  it("builds an RS256 JWT with kid, iss, aud and a short lifetime, verifiable with the public key", () => {
    const jwt = signEnableBankingJwt({
      applicationId: APP_ID,
      privateKeyPem: PRIVATE_PEM,
      nowSeconds: 1_700_000_000,
    });
    const [h, p, s] = jwt.split(".");
    expect(JSON.parse(b64urlDecode(h).toString())).toEqual({ typ: "JWT", alg: "RS256", kid: APP_ID });
    expect(JSON.parse(b64urlDecode(p).toString())).toEqual({
      iss: "enablebanking.com",
      aud: "api.enablebanking.com",
      iat: 1_700_000_000,
      exp: 1_700_000_300,
    });
    const verifier = createVerify("RSA-SHA256").update(`${h}.${p}`);
    expect(verifier.verify(PUBLIC_PEM, b64urlDecode(s))).toBe(true);
  });
});

describe("EnableBankingClient", () => {
  it("startAuthorization posts the consent request with a bearer JWT and returns the bank url", async () => {
    const { impl, calls } = fakeFetch([{ body: { url: "https://bank.example/consent" } }]);
    const client = new EnableBankingClient({
      applicationId: APP_ID,
      privateKeyPem: PRIVATE_PEM,
      fetchImpl: impl,
      baseUrl: "https://api.test",
    });
    const res = await client.startAuthorization({
      aspspName: "Nordea",
      aspspCountry: "FI",
      redirectUrl: "https://finlynq.example/cb",
      state: "state-123",
      validUntil: new Date("2027-01-01T00:00:00Z"),
      psuIpAddress: "10.0.0.1",
    });
    expect(res.url).toBe("https://bank.example/consent");
    expect(calls[0].url).toBe("https://api.test/auth");
    expect(calls[0].init.method).toBe("POST");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(headers["psu-ip-address"]).toBe("10.0.0.1");
    expect(JSON.parse(calls[0].init.body as string)).toEqual({
      access: { valid_until: "2027-01-01T00:00:00.000Z" },
      aspsp: { name: "Nordea", country: "FI" },
      state: "state-123",
      redirect_url: "https://finlynq.example/cb",
      psu_type: "personal",
    });
  });

  it("createSession exchanges the code for a session with its account ids", async () => {
    const { impl, calls } = fakeFetch([{ body: { session_id: "sess-1", accounts: ["acc-a", "acc-b"] } }]);
    const client = new EnableBankingClient({ applicationId: APP_ID, privateKeyPem: PRIVATE_PEM, fetchImpl: impl, baseUrl: "https://api.test" });
    const session = await client.createSession("code-xyz");
    expect(session.accounts).toEqual(["acc-a", "acc-b"]);
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ code: "code-xyz" });
  });

  it("iterateTransactions follows continuation_key across pages and stops when it is absent", async () => {
    const { impl, calls } = fakeFetch([
      { body: { transactions: [{ entry_reference: "1" }], continuation_key: "next" } },
      { body: { transactions: [{ entry_reference: "2" }], continuation_key: null } },
    ]);
    const client = new EnableBankingClient({ applicationId: APP_ID, privateKeyPem: PRIVATE_PEM, fetchImpl: impl, baseUrl: "https://api.test" });
    const seen: string[] = [];
    for await (const page of client.iterateTransactions("acc-a", { dateFrom: "2026-01-01" })) {
      seen.push(...page.map((t) => String(t.entry_reference)));
    }
    expect(seen).toEqual(["1", "2"]);
    expect(calls[0].url).toBe("https://api.test/accounts/acc-a/transactions?date_from=2026-01-01");
    expect(calls[1].url).toBe("https://api.test/accounts/acc-a/transactions?date_from=2026-01-01&continuation_key=next");
  });

  it("turns an HTTP error into an EnableBankingApiError carrying the status", async () => {
    const { impl } = fakeFetch([{ status: 401, body: { message: "bad jwt" } }]);
    const client = new EnableBankingClient({ applicationId: APP_ID, privateKeyPem: PRIVATE_PEM, fetchImpl: impl, baseUrl: "https://api.test" });
    await expect(client.getBalances("acc-a")).rejects.toMatchObject({
      name: "EnableBankingApiError",
      httpStatus: 401,
    });
    await expect(
      (async () => {
        const { impl: i2 } = fakeFetch([{ status: 401, body: "x" }]);
        const c2 = new EnableBankingClient({ applicationId: APP_ID, privateKeyPem: PRIVATE_PEM, fetchImpl: i2, baseUrl: "https://api.test" });
        return c2.getBalances("acc-a");
      })(),
    ).rejects.toBeInstanceOf(EnableBankingApiError);
  });
});
