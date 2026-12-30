/**
 * Composes the weekly (or on-demand) admin-channel status digest (issue #44):
 * everyone NOT `ready`, grouped by state, one line each. Silent-but-for-a-line
 * when everyone is ready. Pure - no network, no D1.
 *
 * `ConnecteamClient.sendChannelMessage` clamps any single message to 500 chars
 * (see connecteam/client.ts), which would silently truncate a roster of any
 * real size mid-sentence. `digestMessages` returns an array instead of one
 * string - the caller sends each chunk as its own channel message - so a long
 * roster is never cut off, only split.
 */
import type { RosterEntry, RosterState } from "./roster.js";
import type { LinkListCounts } from "../sync/linking.js";
import { correctionTopic } from "../sync/messages.js";

export interface DigestEmployee extends RosterEntry {
  /** Best-effort display name; falls back to the id-only label when absent. */
  name?: string | null;
}

type NeedsAttention = Exclude<RosterState, "ready" | "left_out">;

const STATE_ORDER: readonly NeedsAttention[] = ["waiting_on_employee", "waiting_on_admin", "broken"];

/** Each group's heading, with a marker so the groups stand apart in the channel. */
const STATE_LABEL: Record<NeedsAttention, string> = {
  waiting_on_employee: "🟡 Waiting on employee",
  waiting_on_admin: "🟠 Waiting on admin",
  broken: "🔴 Broken",
};

const MAX_CHUNK = 480;

function who(e: DigestEmployee): string {
  const name = (e.name ?? "").trim();
  return name ? `**${name}** (${e.ctUserId})` : `Connecteam user ${e.ctUserId}`;
}

/**
 * One or more admin-channel messages, each already within the 500-char clamp.
 * `linksAwaitingApproval`: new hires on the Link list whose pack isn't approved
 * yet (#143 item 3). `pairs`: confirmed pairs waiting for linking to be started
 * or released (#258). Both shown as a count, never names.
 */
export function digestMessages(
  employees: readonly DigestEmployee[],
  totalCount: number,
  linksAwaitingApproval = 0,
  pairs: Pick<LinkListCounts, "awaitingStart" | "awaitingRelease"> = { awaitingStart: 0, awaitingRelease: 0 },
): string[] {
  const nonReady = employees.filter((e) => e.state !== "ready" && e.state !== "left_out");
  const countLines = [...leftOutLines(employees), ...linkListLines(linksAwaitingApproval), ...pairLines(pairs)];
  if (nonReady.length === 0) {
    const synced = totalCount - employees.filter((e) => e.state === "left_out").length;
    const singular = synced === 1;
    const clear = `✅ All ${synced} employee${singular ? "" : "s"} ${singular ? "is" : "are"} Complete in Employment Hero - no follow-up needed.`;
    return chunk([clear, ...(countLines.length ? ["", ...countLines] : [])]);
  }

  const lines: string[] = [
    `📋 Employment Hero sync status: ${nonReady.length} of ${totalCount} employees need attention.`,
  ];
  for (const state of STATE_ORDER) {
    const group = nonReady.filter((e) => e.state === state);
    if (group.length === 0) continue;
    lines.push("", `**${STATE_LABEL[state]} (${group.length}):**`);
    for (const e of group) {
      const reason = reasonsFor(e).join("; ") || "see the audit log";
      lines.push(`• ${who(e)} — ${reason}`);
    }
  }
  const complete = employees.filter((e) => e.state === "ready").length;
  if (countLines.length || complete) lines.push("", ...countLines, ...(complete ? [`✅ ${complete} complete in Employment Hero`] : []));
  return chunk(lines);
}

/**
 * An employee's open Correction lists EH field names; say them as the employee
 * was asked ("tax declaration", "bank details"), once each, keeping any unknown.
 */
function reasonsFor(e: DigestEmployee): string[] {
  if (e.state !== "waiting_on_employee") return e.reasons;
  return [...new Set(e.reasons.map((f) => correctionTopic(f) ?? f))];
}

/** People left out of the sync by choice: one count line per reason, not a name each (nothing to act on). */
function leftOutLines(employees: readonly DigestEmployee[]): string[] {
  const counts = new Map<string, number>();
  for (const e of employees) {
    if (e.state !== "left_out") continue;
    const why = e.reasons[0] ?? "the field map";
    counts.set(why, (counts.get(why) ?? 0) + 1);
  }
  return [...counts].map(([why, n]) => `**⚪ Left out by choice: ${n}** (${why})`);
}

/** The Link list's one count line, when anyone on it is still waiting for approval. */
function linkListLines(waiting: number): string[] {
  if (waiting <= 0) return [];
  return [`**🔗 ${waiting} ${waiting === 1 ? "person on the link list is" : "people on the link list are"} waiting for approval in Connecteam**`];
}

/** One count line while confirmed pairs wait for the admin to start linking, or to release the rest after the trial. */
function pairLines({ awaitingStart, awaitingRelease }: Pick<LinkListCounts, "awaitingStart" | "awaitingRelease">): string[] {
  const n = awaitingStart || awaitingRelease;
  if (n <= 0) return [];
  const what = awaitingStart ? "waiting for you to start linking" : "waiting for you to release after the trial";
  return [`**🔗 ${n} confirmed ${n === 1 ? "link is" : "links are"} ${what}** (re-run the link stage)`];
}

/** Pack lines into messages no longer than {@link MAX_CHUNK}, splitting on line boundaries only. */
function chunk(lines: readonly string[]): string[] {
  const out: string[] = [];
  let cur = "";
  for (const line of lines) {
    const candidate = cur ? `${cur}\n${line}` : line;
    if (candidate.length > MAX_CHUNK && cur) {
      out.push(cur);
      cur = line;
    } else {
      cur = candidate;
    }
  }
  if (cur) out.push(cur);
  return out.length > 1 ? out.map((c, i) => (i === 0 ? c : `(cont.) ${c}`)) : out;
}
