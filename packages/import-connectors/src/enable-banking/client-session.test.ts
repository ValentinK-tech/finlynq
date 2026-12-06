import { describe, it, expect } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { EnableBankingClient } from "./client";

const PRIVATE_PEM = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey as string;

function clientReplying(body: unknown) {
  const fetchImpl = async () =>
    new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  return new EnableBankingClient({
    applicationId: "app-123",
    privateKeyPem: PRIVATE_PEM,
    fetchImpl,
    baseUrl: "https://api.test",
  });
}

describe("createSession account ids", () => {
  it("reads the uid of each account object the bank returns", async () => {
    const client = clientReplying({
      session_id: "s-1",
      accounts: [{ uid: "acc-a", iban: "SE00" }, { uid: "acc-b" }],
    });
    const session = await client.createSession("code-1");
    expect(session.session_id).toBe("s-1");
    expect(session.accounts).toEqual(["acc-a", "acc-b"]);
  });

  it("still accepts plain id strings", async () => {
    const session = await clientReplying({ session_id: "s-2", accounts: ["acc-c"] }).createSession("code-2");
    expect(session.accounts).toEqual(["acc-c"]);
  });

  it("refuses an account with no id rather than passing it on", async () => {
    await expect(clientReplying({ session_id: "s-3", accounts: [{ iban: "SE00" }] }).createSession("code-3")).rejects.toThrow(
      /without an id/,
    );
  });
});
