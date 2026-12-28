/**
 * Registers the sync's leave webhook in EH. There's one registration for this
 * sync's address, and nobody else's is ever changed. EH's list answers with
 * every secret in full, so nothing EH says here is ever repeated.
 * Checked live: docs/research/2026-12-28-eh-leave-webhook.md.
 */
import { createHmac } from "node:crypto";
import { callApi, type ApiCall, type Result } from "../../src/leave/http.js";
import { object, string } from "../../src/leave/read-fields.js";

export interface LeaveWebhookDeps {
  /** The sync's address, without a path. */
  workerUrl: string;
  ehApiKey: string;
  ehBusinessId: string;
  fetchImpl?: typeof fetch;
}

/** Leave approved as it's entered sends only "Created", so approvals alone would miss it. */
const EVENTS = ["LeaveRequestCreated", "LeaveRequestUpdated", "LeaveRequestApproved", "LeaveRequestDeclined", "LeaveRequestCancelled"];

export async function registerLeaveWebhook(deps: LeaveWebhookDeps & { secret: string }): Promise<"registered" | "updated"> {
  await proveDelivery(deps);
  const body = {
    webHookUri: hookUrl(deps),
    secret: deps.secret,
    description: "Connecteam leave balances",
    isPaused: false,
    filters: EVENTS,
    headers: {},
  };
  const existing = await listOwn(deps);
  if (existing.length === 0) {
    orThrow(await call(deps, "POST", "", () => null, body));
    return "registered";
  }
  for (const id of existing) orThrow(await call(deps, "PUT", `/${encodeURIComponent(id)}`, () => null, { id, ...body }));
  return "updated";
}

/** How many were removed. */
export async function removeLeaveWebhook(deps: LeaveWebhookDeps): Promise<number> {
  const existing = await listOwn(deps);
  // One at a time by ID. A DELETE without an ID takes out every registration in the business.
  for (const id of existing) orThrow(await call(deps, "DELETE", `/${encodeURIComponent(id)}`, () => null));
  return existing.length;
}

function hookUrl(deps: LeaveWebhookDeps): string {
  return `${deps.workerUrl}/webhook/eh-leave`;
}

/** Sends the sync a delivery signed the way EH signs, about nobody, so a wrong secret shows now and not at the first leave. */
async function proveDelivery(deps: LeaveWebhookDeps & { secret: string }): Promise<void> {
  const body = JSON.stringify({ Notifications: [{ EmployeeId: 0, BusinessId: 0 }] });
  const signature = createHmac("sha256", deps.secret).update(body).digest("hex");
  let status: number;
  try {
    const answer = await (deps.fetchImpl ?? fetch)(hookUrl(deps), {
      method: "POST",
      body,
      headers: { "content-type": "application/json", "ms-signature": `sha256=${signature}` },
    });
    status = answer.status;
  } catch {
    throw new Error(`The sync couldn't be reached at ${deps.workerUrl}. Nothing was registered.`);
  }
  if (status === 202) return;
  const why: Record<number, string> = {
    401: "The EH_WEBHOOK_SECRET in .dev.vars isn't the one stored in Cloudflare. Store it again, then rerun this.",
    404: "Leave balances are off in the deployed sync, or it's an older version. Set LEAVE_SYNC, deploy, then rerun this.",
    500: "EH_WEBHOOK_SECRET isn't set in Cloudflare. Store it, then rerun this.",
  };
  throw new Error(`${why[status] ?? `The sync answered ${status} to a test delivery.`} Nothing was registered.`);
}

/** The IDs of the registrations for this sync's address. */
async function listOwn(deps: LeaveWebhookDeps): Promise<string[]> {
  const all = orThrow(
    await call(deps, "GET", "", (answer) => {
      if (!Array.isArray(answer)) throw new Error("not a list");
      return answer.map((one) => {
        const from = object(one, "registration");
        return { id: string(from, "id"), url: string(from, "webHookUri") };
      });
    }),
  );
  return all.filter((one) => one.url.toLowerCase() === hookUrl(deps).toLowerCase()).map((one) => one.id);
}

function call<T>(deps: LeaveWebhookDeps, method: ApiCall<T>["method"], path: string, read: ApiCall<T>["read"], body?: unknown): Promise<Result<T>> {
  return callApi({
    system: "EH",
    method,
    url: `https://api.yourpayroll.com.au/api/v2/business/${encodeURIComponent(deps.ehBusinessId)}/webhookregistrations${path}`,
    headers: { authorization: `Basic ${btoa(`${deps.ehApiKey}:`)}` },
    ...(body === undefined ? {} : { body }),
    read,
    fetchImpl: deps.fetchImpl ?? fetch,
  });
}

function orThrow<T>(result: Result<T>): T {
  if (result.outcome === "ok") return result.data;
  throw new Error(result.outcome === "failed" ? `EH's webhook registrations: ${result.reason}.` : "EH's webhook registrations couldn't be read.");
}
