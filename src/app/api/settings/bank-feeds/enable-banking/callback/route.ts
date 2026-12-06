import { NextRequest, NextResponse } from "next/server";
import { requireEncryption } from "@/lib/auth/require-encryption";
import { publicOrigin } from "@/lib/external-import/enable-banking-config";
import {
  completeConsent,
  createDefaultDeps,
  EnableBankingFlowError,
} from "@/lib/external-import/enable-banking-orchestrator";

/**
 * GET /api/settings/bank-feeds/enable-banking/callback?code=…&state=…
 *
 * The bank redirects the browser here after consent. Verifies the state, exchanges
 * the code for a session, and returns to the bank feeds settings page with a
 * short result in the query string. Nothing secret is put in the URL.
 */
export async function GET(request: NextRequest) {
  const settings = (result: string) =>
    NextResponse.redirect(new URL(`/settings/bank-feeds?enable-banking=${result}`, publicOrigin(request.nextUrl.origin)));

  // The user cancelled at the bank, or the bank reported an error.
  if (request.nextUrl.searchParams.get("error")) return settings("cancelled");

  const code = request.nextUrl.searchParams.get("code") ?? "";
  const state = request.nextUrl.searchParams.get("state") ?? "";
  if (!code || !state) return settings("error");

  // The browser keeps the user's session, so the DEK is available here.
  const auth = await requireEncryption(request);
  if (!auth.ok) return settings("locked");

  try {
    await completeConsent(createDefaultDeps(auth.userId, auth.dek), { code, state });
    return settings("connected");
  } catch (err) {
    if (err instanceof EnableBankingFlowError) return settings("error");
    console.error("[enable-banking/callback] failed", err);
    return settings("error");
  }
}
