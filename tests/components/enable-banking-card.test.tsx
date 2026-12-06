/**
 * @vitest-environment jsdom
 *
 * The Enable Banking card talks to the server only through its routes. These
 * tests fake fetch per URL and check what the user sees and what is sent:
 * the bank picker, the consent request, the reconnect banner, the explicit
 * "Create and import" step, and the result shown after the bank redirects back.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import React from "react";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";

import { EnableBankingCard } from "@/components/enable-banking-card";

const BASE = "/api/settings/bank-feeds/enable-banking";

function envelope(data: unknown) {
  return { ok: true, status: 200, json: async () => ({ success: true, data }) };
}

interface Routes {
  status: unknown;
  banks?: unknown;
  consent?: unknown;
  sync?: unknown;
}

function mockFetch(routes: Routes) {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });
    if (url === `${BASE}/status`) return envelope(routes.status);
    if (url.startsWith(`${BASE}/banks`)) return envelope({ banks: routes.banks ?? [] });
    if (url === `${BASE}/consent`) return envelope(routes.consent ?? { url: "https://bank.example/auth" });
    if (url === `${BASE}/sync`) return envelope(routes.sync);
    throw new Error(`unexpected fetch ${method} ${url}`);
  });
  vi.stubGlobal("fetch", fn);
  return calls;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("Enable Banking card", () => {
  it("loads banks for the chosen country and sends the chosen bank to consent", async () => {
    const calls = mockFetch({
      status: { connected: false, needsReconnect: false, accountCount: 0 },
      banks: [{ name: "Nordea", country: "FI" }],
    });
    render(<EnableBankingCard />);

    const country = await screen.findByLabelText("Country");
    fireEvent.change(country, { target: { value: "FI" } });

    await waitFor(() => expect(screen.getByRole("option", { name: "Nordea" })).toBeTruthy());
    const bank = screen.getByLabelText("Bank") as HTMLSelectElement;
    fireEvent.change(bank, { target: { value: "Nordea" } });

    fireEvent.click(screen.getByRole("button", { name: "Connect bank" }));

    await waitFor(() =>
      expect(calls.some((c) => c.url === `${BASE}/consent` && c.method === "POST")).toBe(true),
    );
    const consent = calls.find((c) => c.url === `${BASE}/consent`);
    expect(consent?.body).toEqual({ aspspName: "Nordea", aspspCountry: "FI" });
  });

  it("shows a reconnect notice and hides Sync when the bank consent has ended", async () => {
    mockFetch({
      status: {
        connected: true,
        needsReconnect: true,
        aspspName: "Nordea",
        accountCount: 2,
      },
    });
    render(<EnableBankingCard />);

    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByText(/consent has ended/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Sync now/ })).toBeNull();
  });

  it("creates accounts only after the user clicks Create and import", async () => {
    const calls = mockFetch({
      status: { connected: true, needsReconnect: false, aspspName: "Nordea", accountCount: 1 },
      sync: {
        staged: [{ accountName: "Nordea 1", newCount: 3, duplicateCount: 0, pendingCount: 1 }],
        unmapped: [{ externalId: "acc-2", label: "Nordea account 2" }],
        existingAccounts: [{ id: 7, name: "Savings", currency: "EUR" }],
        errors: [],
      },
    });
    render(<EnableBankingCard />);

    fireEvent.click(await screen.findByRole("button", { name: /Sync now/ }));
    const importButton = await screen.findByRole("button", { name: /Import linked accounts/ });

    // The first sync sends no choices, so nothing is created.
    const firstSync = calls.find((c) => c.url === `${BASE}/sync`);
    expect(firstSync?.body).toEqual({});

    fireEvent.click(importButton);
    await waitFor(() =>
      expect(calls.filter((c) => c.url === `${BASE}/sync`).length).toBe(2),
    );
    const second = calls.filter((c) => c.url === `${BASE}/sync`)[1];
    expect(second.body).toEqual({ choices: { "acc-2": { mode: "create" } } });
  });

  it("links an unmapped bank account to an existing Finlynq account when the user picks one", async () => {
    const calls = mockFetch({
      status: { connected: true, needsReconnect: false, aspspName: "Nordea", accountCount: 1 },
      sync: {
        staged: [],
        unmapped: [{ externalId: "acc-2", label: "Nordea account 2" }],
        existingAccounts: [{ id: 7, name: "Savings", currency: "EUR" }],
        errors: [],
      },
    });
    render(<EnableBankingCard />);

    fireEvent.click(await screen.findByRole("button", { name: /Sync now/ }));
    const select = (await screen.findByLabelText("Link Nordea account 2")) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "7" } });
    fireEvent.click(screen.getByRole("button", { name: /Import linked accounts/ }));

    await waitFor(() => expect(calls.filter((c) => c.url === `${BASE}/sync`).length).toBe(2));
    const second = calls.filter((c) => c.url === `${BASE}/sync`)[1];
    expect(second.body).toEqual({ choices: { "acc-2": { mode: "existing", accountId: 7 } } });
  });

  it("reports the result of a bank redirect and clears it from the address bar", async () => {
    window.history.replaceState(null, "", "/settings/bank-feeds?enable-banking=connected");
    mockFetch({ status: { connected: false, needsReconnect: false, accountCount: 0 } });
    render(<EnableBankingCard />);

    expect(await screen.findByText(/Bank connected/)).toBeTruthy();
    expect(window.location.search).toBe("");
  });
});

describe("Enable Banking operator setup (admin, self-hosted)", () => {
  type Reply = { ok: boolean; status?: number; body: unknown };

  function stub(routes: Record<string, (init?: RequestInit) => Reply>) {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        const handler = routes[`${method} ${url}`] ?? routes[url];
        if (!handler) throw new Error(`unexpected fetch ${method} ${url}`);
        const reply = handler(init);
        return { ok: reply.ok, status: reply.status ?? (reply.ok ? 200 : 403), json: async () => reply.body };
      }),
    );
    return calls;
  }

  const idle = () => ({
    ok: true,
    body: { success: true, data: { connected: false, needsReconnect: false, accountCount: 0 } },
  });

  it("is hidden from non-admins", async () => {
    const calls = stub({
      [`${BASE}/status`]: idle,
      [`GET ${BASE}/operator-config`]: () => ({ ok: false, status: 403, body: { success: false, error: "Admin access required." } }),
    });
    render(<EnableBankingCard />);
    await waitFor(() => expect(calls.some((c) => c.url === `${BASE}/operator-config`)).toBe(true));
    expect(screen.queryByLabelText("Application id")).toBeNull();
  });

  it("is hidden on a managed install", async () => {
    stub({
      [`${BASE}/status`]: idle,
      [`GET ${BASE}/operator-config`]: () => ({
        ok: true,
        body: { success: true, data: { selfHosted: false, source: null, applicationId: null, keyFingerprint: null, updatedAt: null } },
      }),
    });
    render(<EnableBankingCard />);
    await screen.findByRole("button", { name: /Connect bank/ });
    expect(screen.queryByLabelText("Application id")).toBeNull();
  });

  it("saves the trimmed application id and the key once, then clears the key from the form", async () => {
    const unset = () => ({
      ok: true,
      body: { success: true, data: { selfHosted: true, source: null, applicationId: null, keyFingerprint: null, updatedAt: null } },
    });
    const saved = () => ({
      ok: true,
      body: {
        success: true,
        data: { selfHosted: true, source: "database", applicationId: "app-123", keyFingerprint: "abcdef0123", updatedAt: null },
      },
    });
    const calls = stub({
      [`${BASE}/status`]: idle,
      [`GET ${BASE}/operator-config`]: unset,
      [`PUT ${BASE}/operator-config`]: saved,
    });
    render(<EnableBankingCard />);

    fireEvent.change(await screen.findByLabelText("Application id"), { target: { value: "  app-123  " } });
    const key = screen.getByLabelText("Private key (PEM)") as HTMLTextAreaElement;
    fireEvent.change(key, { target: { value: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    const put = calls.find((c) => c.method === "PUT");
    expect(put?.body).toEqual({
      applicationId: "app-123",
      privateKeyPem: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----",
    });
    expect(await screen.findByText(/key fingerprint abcdef0123/)).toBeTruthy();
    // The form stays for replacing the key, but the typed key is cleared after saving.
    expect((screen.getByLabelText("Private key (PEM)") as HTMLTextAreaElement).value).toBe("");
  });
});
