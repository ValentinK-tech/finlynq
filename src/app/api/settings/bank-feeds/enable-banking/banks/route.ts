import { apiHandler } from "@/lib/api-handler";
import { apiError } from "@/lib/api-response";
import { EnableBankingFlowError, listBanks } from "@/lib/external-import/enable-banking-orchestrator";
import { enableBanking } from "@finlynq/import-connectors";

export const dynamic = "force-dynamic";

/**
 * GET /api/settings/bank-feeds/enable-banking/banks?country=FI
 * The banks Enable Banking offers in one country, for the picker. The list is
 * public catalogue data, so only a signed-in session is required.
 */
export const GET = apiHandler({ auth: "auth" }, async ({ request }) => {
  const country = (request.nextUrl.searchParams.get("country") ?? "").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) return apiError("Choose a country", 400);

  try {
    return { banks: await listBanks(country) };
  } catch (err) {
    if (err instanceof EnableBankingFlowError) return apiError(err.message, 503);
    if (err instanceof enableBanking.EnableBankingApiError) {
      return apiError("The bank service did not answer. Try again.", 502);
    }
    throw err;
  }
});
