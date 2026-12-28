/**
 * The leave module's switch and names (ADR-0017). Shared with the deploy
 * config, so the queues it names are the ones the Worker answers to. `update.sh`
 * has its own copy of the queue names, and a test compares them.
 */

/** `preview` works everything out and writes nothing to Connecteam. */
export type LeaveMode = "off" | "preview" | "on";

/** `LEAVE_SYNC` as a mode. Anything unrecognised is off. */
export function leaveMode(value: string | undefined): LeaveMode {
  const mode = value?.trim().toLowerCase();
  return mode === "preview" || mode === "on" ? mode : "off";
}

export const LEAVE_QUEUE_NAME = "eh-payroll-sync-leave-queue";
export const LEAVE_DLQ_NAME = "eh-payroll-sync-leave-dlq";
