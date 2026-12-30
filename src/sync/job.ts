/**
 * The unit of sync work carried on the queue. Identifiers only - never PII.
 * Lives here (not in env.ts) so pure, node-tested modules can import it without
 * pulling in the Workers runtime types.
 */
export interface SyncJob {
  /**
   * What asked for the sync. `approval`: their onboarding pack was approved,
   * so it's never gated. `profile_update`: a Connecteam edit. `link`: the
   * sweep queued a confirmed pair whose turn it is (#258), approved or not,
   * so it's gated like an edit: with the pair gone by the time it runs, an
   * unapproved person mustn't be created in EH.
   */
  reason: "approval" | "profile_update" | "link";
  ctUserId: number;
  /** Connecteam event time (epoch ms) for last-write-wins ordering. */
  eventTimestamp: number;
}
