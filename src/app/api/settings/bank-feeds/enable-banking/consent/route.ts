import { apiHandler } from "@/lib/api-handler";
import { apiError } from "@/lib/api-response";
import {
  createDefaultDeps,
  EnableBankingFlowError,
  startConsent,
} from "@/lib/external-import/enable-banking-orchestrator";
import { enableBanking } from "@finlynq/import-connectors";

export const dynamic = "force-dynamic";

/**
 * POST /api/settings/bank-feeds/enable-banking/consent
 *
 * Body: { aspspName, aspspCountry } (a bank from the ASPSP list). Returns
 * { success, data: { url } }: send the browser to url to consent at the bank.
 * The bank redirects back to /api/settings/bank-feeds/enable-banking/callback.
 */
export const POST = apiHandler({ auth: "encryption" }, async ({ request, userId, dek }) => {
  let body: { aspspName?: unknown; aspspCountry?: unknown };
  try {
    body = await request.json();
  } catch {
    return apiError("Invalid request", 400);
  }
  const aspspName = typeof body.aspspName === "string" ? body.aspspName.trim() : "";
  const aspspCountry = typeof body.aspspCountry === "string" ? body.aspspCountry.trim().toUpperCase() : "";
  if (!aspspName || !/^[A-Z]{2}$/.test(aspspCountry)) {
    return apiError("Choose a bank", 400);
  }

  const redirectUrl = new URL("/api/settings/bank-feeds/enable-banking/callback", request.nextUrl.origin).toString();
  try {
    return await startConsent(createDefaultDeps(userId, dek as Buffer), { aspspName, aspspCountry, redirectUrl });
  } catch (err) {
    if (err instanceof EnableBankingFlowError) return apiError(err.message, 503);
    if (err instanceof enableBanking.EnableBankingApiError) return apiError(err.message, 502);
    throw err;
  }
});
