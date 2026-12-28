/**
 * EH's leave webhook. A delivery is only a nudge: it says whose balance to
 * refresh, and the job then reads the real figures from EH. Shape and signing
 * checked live: docs/research/2026-12-28-eh-leave-webhook.md.
 *
 * The body holds the person's name and notes, so it's never logged or stored.
 */
import type { Context } from "hono";
import { logEvent } from "../log.js";
import { describeShape } from "../webhook/inbound.js";
import { queueRefresh, type LeaveEnv } from "./queue.js";
import { leaveMode } from "./settings.js";
import { LeaveStore } from "./store.js";

export async function handleLeaveWebhook(c: Context<{ Bindings: LeaveEnv }>): Promise<Response> {
  if (leaveMode(c.env.LEAVE_SYNC) === "off") return c.json({ error: "not found" }, 404);
  const secret = c.env.EH_WEBHOOK_SECRET?.trim();
  if (!secret) {
    logEvent({ evt: "leave_webhook", status: 500, reason: "EH_WEBHOOK_SECRET isn't set" });
    return c.json({ error: "webhook secret not configured" }, 500);
  }
  const raw = await c.req.arrayBuffer();
  if (!(await isSigned(raw, c.req.header("ms-signature") ?? "", secret))) {
    logEvent({ evt: "leave_webhook", status: 401 });
    return c.json({ error: "invalid or missing signature" }, 401);
  }

  const payload = parse(raw);
  const people = readPeople(payload);
  if (people.length === 0) {
    logEvent({ evt: "leave_webhook", status: 400, shape: describeShape(payload) });
    return c.json({ error: "no employee in payload" }, 400);
  }
  const ours = people.filter((person) => String(person.businessId) === c.env.EH_BUSINESS_ID.trim());
  let ctUserIds: number[];
  try {
    ctUserIds = await new LeaveStore(c.env.DB).findByEhEmployeeIds(ours.map((person) => person.employeeId));
    await queueRefresh(c.env, ctUserIds);
  } catch {
    logEvent({ evt: "leave_webhook", status: 503, reason: "couldn't queue the refresh" });
    return c.json({ error: "could not enqueue" }, 503);
  }
  logEvent({ evt: "leave_webhook", status: 202, ctUserIds });
  return c.json({ ok: true }, 202);
}

/** `sha256=` then the HMAC SHA-256 of the raw body in hex, in either letter case. */
async function isSigned(raw: ArrayBuffer, header: string, secret: string): Promise<boolean> {
  const hex = /^sha256=([0-9a-f]{64})$/i.exec(header.trim())?.[1];
  if (!hex) return false;
  const signature = Uint8Array.from(hex.match(/../g)!, (byte) => parseInt(byte, 16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, signature, raw); // Compares in constant time.
}

function parse(raw: ArrayBuffer): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return undefined;
  }
}

function readPeople(payload: unknown): Array<{ employeeId: number; businessId: unknown }> {
  const list = (payload as { Notifications?: unknown } | null | undefined)?.Notifications;
  if (!Array.isArray(list)) return [];
  return list.flatMap((item: { EmployeeId?: unknown; BusinessId?: unknown } | null) =>
    typeof item?.EmployeeId === "number" ? [{ employeeId: item.EmployeeId, businessId: item.BusinessId }] : [],
  );
}
