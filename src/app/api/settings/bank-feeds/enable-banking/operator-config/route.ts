import { z } from "zod";
import { apiHandler } from "@/lib/api-handler";
import { apiError } from "@/lib/api-response";
import { clientIp, logAdminAction } from "@/lib/admin-audit";
import { getUserById } from "@/lib/auth/queries";
import {
  clearOperatorConfig,
  createDbOperatorConfigStore,
  getOperatorConfigStatus,
  MAX_PEM_LENGTH,
  OperatorConfigError,
  saveOperatorConfig,
} from "@/lib/external-import/enable-banking-config";

export const dynamic = "force-dynamic";

/**
 * Enable Banking operator configuration (self-hosted installs, admins only).
 *
 *   GET    → status: where the credentials come from, the application id, a key fingerprint
 *   PUT    → save { applicationId, privateKeyPem }; the key is stored encrypted
 *   DELETE → remove the stored key
 *
 * The private key is never returned. Only the fingerprint of its public half is.
 */

const saveBody = z.object({
  applicationId: z.string().trim().min(4).max(100),
  privateKeyPem: z.string().min(100).max(MAX_PEM_LENGTH),
});

/** Null when the caller is an admin, otherwise the 403 to return. */
async function adminOnly(userId: string) {
  const user = await getUserById(userId);
  if (!user || user.role !== "admin") return apiError("Admin access required.", 403);
  return null;
}

export const GET = apiHandler({ auth: "auth" }, async ({ userId }) => {
  const denied = await adminOnly(userId);
  if (denied) return denied;
  return getOperatorConfigStatus(createDbOperatorConfigStore());
});

export const PUT = apiHandler({ auth: "auth", body: saveBody }, async ({ request, userId, body }) => {
  const denied = await adminOnly(userId);
  if (denied) return denied;
  try {
    const { fingerprint } = await saveOperatorConfig(createDbOperatorConfigStore(), {
      applicationId: body.applicationId,
      privateKeyPem: body.privateKeyPem,
      updatedBy: userId,
    });
    await logAdminAction({
      adminUserId: userId,
      action: "connector_config_set",
      after: { connector: "enable-banking", applicationId: body.applicationId.trim(), keyFingerprint: fingerprint },
      ip: clientIp(request),
    });
    return getOperatorConfigStatus(createDbOperatorConfigStore());
  } catch (err) {
    if (err instanceof OperatorConfigError) return apiError(err.message, err.status);
    throw err;
  }
});

export const DELETE = apiHandler({ auth: "auth" }, async ({ request, userId }) => {
  const denied = await adminOnly(userId);
  if (denied) return denied;
  try {
    await clearOperatorConfig(createDbOperatorConfigStore());
    await logAdminAction({
      adminUserId: userId,
      action: "connector_config_cleared",
      after: { connector: "enable-banking" },
      ip: clientIp(request),
    });
    return getOperatorConfigStatus(createDbOperatorConfigStore());
  } catch (err) {
    if (err instanceof OperatorConfigError) return apiError(err.message, err.status);
    throw err;
  }
});
