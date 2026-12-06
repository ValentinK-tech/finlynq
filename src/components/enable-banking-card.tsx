"use client";

/**
 * Enable Banking connection card for /settings/bank-feeds (European banks, PSD2).
 *
 * Connect: pick a country and a bank, then the browser goes to the bank to
 * consent and comes back to this page (the callback sets ?enable-banking=…).
 * Sync: booked transactions are staged for review at /import/pending, as with
 * SimpleFIN. Accounts that have no mapping yet are created only when the user
 * clicks "Create and import", never silently.
 *
 * Routes return apiHandler's envelope ({ success, data }), so responses are
 * unwrapped with `.data`.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { parseSaveError } from "@/lib/save-error";
import { cn } from "@/lib/utils";
import { Globe, Loader2, RefreshCw, CheckCircle2, AlertTriangle, Link2 } from "lucide-react";

const BASE = "/api/settings/bank-feeds/enable-banking";

/** Countries Enable Banking covers that a Finlynq user is likely to need. Names come from Intl. */
const COUNTRY_CODES = [
  "FI", "SE", "NO", "DK", "IS", "EE", "LV", "LT", "PL", "DE", "NL", "BE", "LU",
  "FR", "ES", "PT", "IT", "AT", "IE", "GB", "CZ", "SK", "SI", "HR", "HU", "RO",
  "BG", "GR", "CY", "MT", "CH",
];

interface EbStatus {
  connected: boolean;
  needsReconnect: boolean;
  aspspName?: string;
  accountCount: number;
  lastSyncAt?: string;
}

interface EbBank {
  name: string;
  country: string;
}

interface EbSyncResult {
  staged: Array<{
    accountName: string;
    newCount: number;
    duplicateCount: number;
    pendingCount: number;
  }>;
  unmapped: Array<{ externalId: string; label: string }>;
  existingAccounts: Array<{ id: number; name: string; currency: string }>;
  errors: string[];
}

/** Value of the per-account selector meaning "create a new Finlynq account". */
const CREATE_NEW = "create";

type CallbackResult = "connected" | "cancelled" | "error" | "locked";

const CALLBACK_MESSAGES: Record<CallbackResult, { tone: "ok" | "warn"; text: string }> = {
  connected: { tone: "ok", text: "Bank connected. Sync to import its transactions." },
  cancelled: { tone: "warn", text: "The bank connection was cancelled." },
  error: { tone: "warn", text: "The bank connection could not be completed. Try again." },
  locked: { tone: "warn", text: "Unlock your session, then connect the bank again." },
};

function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function countryName(code: string): string {
  try {
    return new Intl.DisplayNames(undefined, { type: "region" }).of(code) ?? code;
  } catch {
    return code;
  }
}

interface OperatorStatus {
  selfHosted: boolean;
  source: "environment" | "database" | null;
  applicationId: string | null;
  keyFingerprint: string | null;
  updatedAt: string | null;
}

/**
 * Admin-only setup on self-hosted installs. Non-admins and managed installs get a
 * 403 or selfHosted=false from the status route, and this renders nothing. The
 * private key is sent once on save and never shown again.
 */
function OperatorSetup() {
  const [status, setStatus] = useState<OperatorStatus | null>(null);
  const [appId, setAppId] = useState("");
  const [pem, setPem] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`${BASE}/operator-config`);
      if (!res.ok) {
        setStatus(null);
        return;
      }
      const body = await res.json();
      setStatus(body.data as OperatorStatus);
    } catch {
      setStatus(null);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (!status?.selfHosted) return null;

  async function save() {
    setSaving(true);
    setError("");
    try {
      const res = await fetch(`${BASE}/operator-config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ applicationId: appId.trim(), privateKeyPem: pem }),
      });
      if (!res.ok) {
        setError(await parseSaveError(res, "Could not save the key"));
        return;
      }
      const body = await res.json();
      setStatus(body.data as OperatorStatus);
      setAppId("");
      setPem("");
    } catch {
      setError("Could not save the key");
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    setRemoving(true);
    try {
      const res = await fetch(`${BASE}/operator-config`, { method: "DELETE" });
      if (!res.ok) {
        setError(await parseSaveError(res, "Could not remove the key"));
        return;
      }
      const body = await res.json();
      setStatus(body.data as OperatorStatus);
      setConfirmRemove(false);
    } catch {
      setError("Could not remove the key");
    } finally {
      setRemoving(false);
    }
  }

  return (
    <div className="space-y-3 border-t pt-4">
      <p className="text-sm font-medium">Connection settings (admin)</p>
      {status.source === "environment" ? (
        <p className="text-xs text-muted-foreground">
          Set by the server&apos;s environment variables. The form below is not used while they are set.
        </p>
      ) : status.source === "database" ? (
        <p className="text-xs text-muted-foreground">
          Application id {status.applicationId} · key fingerprint {status.keyFingerprint}
          {status.updatedAt ? ` · saved ${formatDateTime(status.updatedAt)}` : ""}
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">Not set up yet.</p>
      )}

      {status.source !== "environment" && (
        <div className="space-y-3">
          <div className="space-y-1">
            <label htmlFor="eb-app-id" className="block text-sm font-medium">
              Application id
            </label>
            <input
              id="eb-app-id"
              value={appId}
              onChange={(e) => setAppId(e.target.value)}
              disabled={saving}
              autoComplete="off"
              className="h-8 w-full rounded-lg border border-input bg-transparent px-2 text-sm font-mono outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="eb-private-key" className="block text-sm font-medium">
              Private key (PEM)
            </label>
            <textarea
              id="eb-private-key"
              value={pem}
              onChange={(e) => setPem(e.target.value)}
              disabled={saving}
              rows={5}
              spellCheck={false}
              autoComplete="off"
              placeholder="-----BEGIN PRIVATE KEY-----"
              className="w-full min-w-0 rounded-lg border border-input bg-transparent px-2.5 py-2 text-xs font-mono outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
            />
          </div>
          {error && <p className="text-sm text-destructive">{error}</p>}
          <div className="flex items-center justify-between gap-3">
            {status.source === "database" ? (
              <Button
                variant="outline"
                size="sm"
                className="text-destructive hover:text-destructive"
                onClick={() => setConfirmRemove(true)}
              >
                Remove key
              </Button>
            ) : (
              <span />
            )}
            <Button size="sm" onClick={save} disabled={saving || !appId.trim() || !pem.trim()}>
              {saving ? "Saving…" : "Save"}
            </Button>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmRemove}
        onOpenChange={setConfirmRemove}
        title="Remove the Enable Banking key"
        description={
          <>
            Remove the stored key? Bank connections stop working until you save a key again. Imported
            transactions are kept.
          </>
        }
        confirmLabel="Remove"
        busyLabel="Removing…"
        busy={removing}
        onConfirm={remove}
      />
    </div>
  );
}

export function EnableBankingCard() {
  const [status, setStatus] = useState<EbStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  const [country, setCountry] = useState("");
  const [banks, setBanks] = useState<EbBank[]>([]);
  const [banksLoading, setBanksLoading] = useState(false);
  const [bankName, setBankName] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState("");

  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState("");
  const [syncResult, setSyncResult] = useState<EbSyncResult | null>(null);
  /** Per unmapped bank account: CREATE_NEW or the id of an existing Finlynq account. */
  const [links, setLinks] = useState<Record<string, string>>({});

  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

  const [callbackNote, setCallbackNote] = useState<{ tone: "ok" | "warn"; text: string } | null>(null);

  const countryOptions = useMemo(
    () =>
      COUNTRY_CODES.map((code) => ({ code, name: countryName(code) })).sort((a, b) =>
        a.name.localeCompare(b.name),
      ),
    [],
  );

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    try {
      const res = await fetch(`${BASE}/status`);
      if (!res.ok) {
        setLoadError(await parseSaveError(res, "Failed to load bank connection status"));
        setStatus(null);
        return;
      }
      const body = await res.json();
      setStatus(body.data as EbStatus);
    } catch {
      setLoadError("Failed to load bank connection status");
      setStatus(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // The callback returns here with ?enable-banking=<result>. Show it once, then clear it from the URL.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const result = params.get("enable-banking") as CallbackResult | null;
    if (!result || !(result in CALLBACK_MESSAGES)) return;
    setCallbackNote(CALLBACK_MESSAGES[result]);
    params.delete("enable-banking");
    const qs = params.toString();
    window.history.replaceState(null, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
  }, []);

  useEffect(() => {
    if (!country) {
      setBanks([]);
      setBankName("");
      return;
    }
    let cancelled = false;
    setBanksLoading(true);
    setBankName("");
    (async () => {
      try {
        const res = await fetch(`${BASE}/banks?country=${encodeURIComponent(country)}`);
        if (!res.ok) {
          if (!cancelled) setConnectError(await parseSaveError(res, "Failed to load banks"));
          return;
        }
        const body = await res.json();
        if (!cancelled) setBanks((body.data.banks as EbBank[]) ?? []);
      } catch {
        if (!cancelled) setConnectError("Failed to load banks");
      } finally {
        if (!cancelled) setBanksLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [country]);

  async function handleConnect() {
    if (!bankName || !country) return;
    setConnecting(true);
    setConnectError("");
    try {
      const res = await fetch(`${BASE}/consent`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ aspspName: bankName, aspspCountry: country }),
      });
      if (!res.ok) {
        setConnectError(await parseSaveError(res, "Failed to start the bank connection"));
        return;
      }
      const body = await res.json();
      // Leave for the bank. The callback brings the user back here.
      window.location.assign(body.data.url as string);
    } catch {
      setConnectError("Failed to start the bank connection");
    } finally {
      setConnecting(false);
    }
  }

  async function runSync(
    choices?: Record<string, { mode: "create" } | { mode: "existing"; accountId: number }>,
    fullHistory = false,
  ) {
    setSyncing(true);
    setSyncError("");
    setSyncResult(null);
    try {
      const res = await fetch(`${BASE}/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...(choices ? { choices } : {}), ...(fullHistory ? { fullHistory: true } : {}) }),
      });
      if (!res.ok) {
        setSyncError(await parseSaveError(res, "Sync failed"));
        // 409 means the bank asked for a reconnect; refresh status so the banner shows.
        if (res.status === 409) await load();
        return;
      }
      const body = await res.json();
      const data = body.data as EbSyncResult;
      setSyncResult(data);
      // Default each new account to "create", as before, so nothing is linked by surprise.
      setLinks(Object.fromEntries(data.unmapped.map((u) => [u.externalId, CREATE_NEW])));
      await load();
    } catch {
      setSyncError("Sync failed");
    } finally {
      setSyncing(false);
    }
  }

  async function handleDisconnect() {
    setDisconnecting(true);
    try {
      const res = await fetch(`${BASE}/disconnect`, { method: "DELETE" });
      if (!res.ok) return;
      setConfirmDisconnect(false);
      setSyncResult(null);
      await load();
    } finally {
      setDisconnecting(false);
    }
  }

  const newTotal = syncResult ? syncResult.staged.reduce((n, s) => n + s.newCount, 0) : 0;
  const connected = status?.connected === true;

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-sky-100 text-sky-600 dark:bg-sky-950 dark:text-sky-300">
            <Globe className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <CardTitle className="text-base flex items-center gap-2">
              European banks (Enable Banking)
              {connected && !status?.needsReconnect && (
                <Badge variant="outline" className="text-xs text-emerald-600 border-emerald-600/40">
                  <CheckCircle2 className="h-3 w-3 mr-1" /> Connected
                </Badge>
              )}
            </CardTitle>
            <CardDescription>
              Live feed from banks in the EU, UK, Norway and Switzerland, through Enable Banking. You
              consent at your bank; Finlynq never sees your bank login. Transactions go to your import
              review queue, the same as SimpleFIN. Consent lasts up to 180 days, then you connect again.
            </CardDescription>
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {callbackNote && (
          <div
            role="status"
            className={cn(
              "flex items-start gap-2 rounded-lg border px-3 py-2 text-xs",
              callbackNote.tone === "ok"
                ? "border-emerald-600/30 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-400"
                : "border-amber-600/30 bg-amber-50 text-amber-700 dark:bg-amber-950/30 dark:text-amber-400",
            )}
          >
            <span>{callbackNote.text}</span>
          </div>
        )}

        {loading ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading…
          </div>
        ) : loadError ? (
          <div className="flex items-center justify-between gap-3">
            <p className="text-sm text-destructive">{loadError}</p>
            <Button variant="outline" size="sm" onClick={load}>
              Retry
            </Button>
          </div>
        ) : connected ? (
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-3">
              <p className="text-sm text-muted-foreground min-w-0 truncate">
                {status?.aspspName ?? "Bank"} · {status?.accountCount ?? 0} account
                {status?.accountCount === 1 ? "" : "s"}
                {status?.lastSyncAt ? ` · last synced ${formatDateTime(status.lastSyncAt)}` : " · not synced yet"}
              </p>
              <div className="flex items-center gap-2 shrink-0">
                {!status?.needsReconnect && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => runSync(undefined, true)}
                    disabled={syncing}
                    title="Ask the bank for the last 90 days, whatever the last sync was"
                  >
                    Load 90 days
                  </Button>
                )}
                {!status?.needsReconnect && (
                  <Button size="sm" onClick={() => runSync()} disabled={syncing}>
                    {syncing ? (
                      <>
                        <Loader2 className="h-4 w-4 mr-1.5 animate-spin" /> Syncing…
                      </>
                    ) : (
                      <>
                        <RefreshCw className="h-4 w-4 mr-1.5" /> Sync now
                      </>
                    )}
                  </Button>
                )}
                <Button
                  variant="outline"
                  size="sm"
                  className="text-destructive hover:text-destructive"
                  onClick={() => setConfirmDisconnect(true)}
                >
                  Disconnect
                </Button>
              </div>
            </div>

            {status?.needsReconnect && (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-600/30 bg-amber-50 dark:bg-amber-950/30 px-3 py-2 text-xs text-amber-700 dark:text-amber-400"
              >
                <span className="flex items-center gap-1.5">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  The bank&apos;s consent has ended. Choose the bank below to connect it again.
                </span>
              </div>
            )}

            {syncError && <p className="text-sm text-destructive">{syncError}</p>}

            {syncResult && (
              <div className="rounded-xl border bg-muted/30 p-4 space-y-2">
                <p className="text-sm font-medium">
                  {newTotal > 0 ? "Ready for review" : "Nothing new to import"}
                </p>
                <p className="text-sm text-muted-foreground">
                  {newTotal} new transaction{newTotal === 1 ? "" : "s"} from {syncResult.staged.length} account
                  {syncResult.staged.length === 1 ? "" : "s"}.
                  {syncResult.staged.some((s) => s.pendingCount > 0)
                    ? " Pending transactions are not imported yet."
                    : ""}
                </p>
                {syncResult.unmapped.length > 0 && (
                  <div className="space-y-2 pt-1">
                    <p className="text-sm text-muted-foreground">
                      {syncResult.unmapped.length === 1
                        ? "A bank account is not linked to Finlynq yet. Choose where its transactions go."
                        : `${syncResult.unmapped.length} bank accounts are not linked to Finlynq yet. Choose where each one goes.`}
                    </p>
                    {syncResult.unmapped.map((u) => (
                      <div key={u.externalId} className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-sm font-medium">{u.label}</span>
                        <select
                          aria-label={`Link ${u.label}`}
                          value={links[u.externalId] ?? CREATE_NEW}
                          disabled={syncing}
                          onChange={(e) => setLinks((prev) => ({ ...prev, [u.externalId]: e.target.value }))}
                          className="h-8 max-w-[60%] rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
                        >
                          <option value={CREATE_NEW}>Create a new account</option>
                          {syncResult.existingAccounts.map((a) => (
                            <option key={a.id} value={String(a.id)}>
                              Link to {a.name} ({a.currency})
                            </option>
                          ))}
                        </select>
                      </div>
                    ))}
                    <div className="flex justify-end">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={syncing}
                        onClick={() =>
                          runSync(
                            Object.fromEntries(
                              syncResult.unmapped.map((u) => {
                                const value = links[u.externalId] ?? CREATE_NEW;
                                return [
                                  u.externalId,
                                  value === CREATE_NEW
                                    ? { mode: "create" as const }
                                    : { mode: "existing" as const, accountId: Number(value) },
                                ];
                              }),
                            ),
                          )
                        }
                      >
                        <Link2 className="h-3.5 w-3.5 mr-1" /> Import linked accounts
                      </Button>
                    </div>
                  </div>
                )}
                {syncResult.errors.length > 0 && (
                  <p className="text-xs text-amber-600">
                    {syncResult.errors.length} account{syncResult.errors.length === 1 ? "" : "s"} had a problem.
                    The others synced.
                  </p>
                )}
              </div>
            )}
          </div>
        ) : null}

        {/* Connect (or reconnect) with a bank. Shown when not connected, or when consent lapsed. */}
        {(!connected || status?.needsReconnect) && !loading && !loadError && (
          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label htmlFor="eb-country" className="block text-sm font-medium">
                  Country
                </label>
                <select
                  id="eb-country"
                  value={country}
                  onChange={(e) => setCountry(e.target.value)}
                  disabled={connecting}
                  className="h-8 w-full rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
                >
                  <option value="">Choose a country…</option>
                  {countryOptions.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <label htmlFor="eb-bank" className="block text-sm font-medium">
                  Bank
                </label>
                <select
                  id="eb-bank"
                  value={bankName}
                  onChange={(e) => setBankName(e.target.value)}
                  disabled={!country || banksLoading || connecting}
                  className="h-8 w-full rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50 dark:bg-input/30"
                >
                  <option value="">
                    {banksLoading ? "Loading banks…" : country ? "Choose a bank…" : "Choose a country first"}
                  </option>
                  {banks.map((b) => (
                    <option key={b.name} value={b.name}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {connectError && <p className="text-sm text-destructive">{connectError}</p>}

            <div className="flex items-center justify-end">
              <Button size="sm" onClick={handleConnect} disabled={connecting || !bankName}>
                {connecting ? (
                  <>
                    <Loader2 className="h-4 w-4 mr-1.5 animate-spin" /> Opening your bank…
                  </>
                ) : (
                  "Connect bank"
                )}
              </Button>
            </div>
          </div>
        )}
        <OperatorSetup />
      </CardContent>

      <ConfirmDialog
        open={confirmDisconnect}
        onOpenChange={setConfirmDisconnect}
        title="Disconnect European bank"
        description={
          <>
            Remove the stored bank connection? No more transactions will be pulled. Already-imported
            transactions are kept.
          </>
        }
        confirmLabel="Disconnect"
        busyLabel="Disconnecting…"
        busy={disconnecting}
        onConfirm={handleDisconnect}
      />
    </Card>
  );
}
