/**
 * D1 schema. Holds identifiers, sync bookkeeping and an audit trail only -
 * never a TFN, bank detail or any other employee value. Keep it that way.
 */
import { sqliteTable, text, integer, index, primaryKey } from "drizzle-orm/sqlite-core";
import { ROLLUP_KINDS } from "../sync/gateway.js";

/** Connecteam user <-> Employment Hero employee, plus per-person sync state. */
export const employeeMap = sqliteTable("employee_map", {
  ctUserId: integer("ct_user_id").primaryKey(),
  ehEmployeeId: text("eh_employee_id"),
  /** Connecteam event time (epoch ms) of the last change we synced. */
  lastSyncedTs: integer("last_synced_ts"),
  /** Consecutive failed correction cycles; resets to 0 on a successful sync. */
  failureCycleCount: integer("failure_cycle_count").notNull().default(0),
  /** Hash of the last cleanly-synced mapped payload; NULL after any non-clean outcome. */
  lastPayloadHash: text("last_payload_hash"),
  /** The `sync_log.outcome` of the most recent attempt - lets the recheck pass (#43) find every follow_up row without scanning sync_log. */
  lastOutcome: text("last_outcome", {
    enum: ["ok", "correction", "follow_up", "retry", "dead_letter", "resolved", "collision", "excluded", "existing_match"],
  }),
  /** When this person became a Linked employee (epoch ms); NULL for everyone else (ADR-0009). */
  linkedAt: integer("linked_at"),
  /** A Linked employee's Baseline as JSON: a key id plus a keyed fingerprint per unit, never a value. */
  baseline: text("baseline"),
  /** The Payroll ID (EH `externalId`) used at the first sync or link; the match key from then on (ADR-0011). */
  externalId: text("external_id"),
  updatedAt: integer("updated_at").notNull(),
});

/**
 * What the admin saved in the wizard's link stage: pairs waiting for their
 * turn to link (#258), and "New hire, not this person" (a NULL
 * `ehEmployeeId`, ADR-0010) waiting for approval. Identifiers only.
 */
export const pendingLink = sqliteTable("pending_link", {
  ctUserId: integer("ct_user_id").primaryKey(),
  ehEmployeeId: text("eh_employee_id"),
  confirmedAt: integer("confirmed_at").notNull(),
  /** When the sweep queued this person for the link (#155); cleared when the link is confirmed again. */
  queuedAt: integer("queued_at"),
  /** The Baseline taken at confirmation (#230), as `employee_map.baseline`. NULL before it existed, and for a new hire. */
  baseline: text("baseline"),
  /** The EH External ID the admin saw when they chose to replace it (#226). NULL: kept. */
  externalIdToReplace: text("external_id_to_replace"),
});

/**
 * People flagged in the link stage and saved with no link (#264): `undecided`
 * ones are held on approval, never created. `dont_link` only tells the next
 * link stage the admin had decided.
 */
export const unlinkedUser = sqliteTable("unlinked_user", {
  ctUserId: integer("ct_user_id").primaryKey(),
  decision: text("decision", { enum: ["undecided", "dont_link"] }).notNull(),
  savedAt: integer("saved_at").notNull(),
});

/** People the admin unlinked (#312), and the EH employee each was linked to, until they're linked again or created. */
export const unlinkedFrom = sqliteTable("unlinked_from", {
  ctUserId: integer("ct_user_id").primaryKey(),
  ehEmployeeId: text("eh_employee_id").notNull(),
  unlinkedAt: integer("unlinked_at").notNull(),
});

/** People the admin left out of the sync (#312). `endedAt`: included again, and waiting for the sweep to queue them. */
export const notIncluded = sqliteTable("not_included", {
  ctUserId: integer("ct_user_id").primaryKey(),
  savedAt: integer("saved_at").notNull(),
  endedAt: integer("ended_at"),
});

/** The trial pairs: the up-to-5 that may link before the admin releases the rest (#258, ADR-0018). */
export const linkTrial = sqliteTable("link_trial", {
  ctUserId: integer("ct_user_id").primaryKey(),
  /** The newest `sync_log.id` when the trial started: only a later row says how their link went. */
  afterLogId: integer("after_log_id").notNull(),
});

/** People the sync found archived in Connecteam (#263), until it returns them again. */
export const archivedUser = sqliteTable("archived_user", {
  ctUserId: integer("ct_user_id").primaryKey(),
  foundAt: integer("found_at").notNull(),
});

/** Last-seen state of each onboarding-pack assignment, for the approval sweep diff. */
export const onboardingState = sqliteTable(
  "onboarding_state",
  {
    assignmentId: integer("assignment_id").primaryKey(),
    ctUserId: integer("ct_user_id").notNull(),
    status: text("status", { enum: ["in_progress", "completed"] }).notNull(),
    isWaitingApproval: integer("is_waiting_approval", { mode: "boolean" }).notNull().default(false),
    seenAt: integer("seen_at").notNull(),
  },
  (t) => [index("idx_onboarding_state_user").on(t.ctUserId)],
);

/** Append-only audit log. `detail` carries field NAMES and status only. */
export const syncLog = sqliteTable(
  "sync_log",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    ctUserId: integer("ct_user_id").notNull(),
    at: integer("at").notNull(),
    outcome: text("outcome", {
      enum: ["ok", "correction", "follow_up", "retry", "dead_letter", "resolved", "collision", "excluded", "existing_match", "archived"],
    }).notNull(),
    detail: text("detail"),
  },
  (t) => [index("idx_sync_log_user_at").on(t.ctUserId, t.at)],
);

/** Operational counters and markers surfaced by /health. Counts and timestamps only. */
export const syncMeta = sqliteTable("sync_meta", {
  key: text("key").primaryKey(),
  num: integer("num").notNull().default(0),
  updatedAt: integer("updated_at").notNull(),
});

/** This client's own settings as JSON, by `SettingKey` (#305, ADR-0019). Read and written in src/settings/saved.ts and scripts/lib/saved-settings.ts. */
export const clientSettings = sqliteTable("client_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  savedAt: integer("saved_at").notNull(),
});

/**
 * Who got an Existing-match, Link or Admin success notice recently, and who waits for a
 * Bulk summary instead (#193, #199, ADR-0013). One row per person per kind. Identifiers and times only.
 */
export const noticeRollup = sqliteTable(
  "notice_rollup",
  {
    kind: text("kind", { enum: ROLLUP_KINDS }).notNull(),
    ctUserId: integer("ct_user_id").notNull(),
    /** When their latest notice of this kind was sent or rolled up (epoch ms). */
    at: integer("at").notNull(),
    rolledUp: integer("rolled_up", { mode: "boolean" }).notNull().default(false),
    /** The Bulk summary they were picked for, by when it was picked; NULL until then. */
    summaryAt: integer("summary_at"),
  },
  (t) => [primaryKey({ columns: [t.kind, t.ctUserId] }), index("idx_notice_rollup_kind_at").on(t.kind, t.at)],
);
