/**
 * The link list's data (#153): which Connecteam user matches which EH
 * employee, for the wizard's link stage (#132, #137). Pure - the caller
 * fetches both sides and the D1 rows. Matches on email and name, and suggests
 * close names (#311), some by a shared mobile. TFN and date of birth are never
 * read, and the mobile is only compared, so none reaches the integrator's terminal.
 */
import type { OnboardingAssignment } from "../../src/connecteam/types.js";
import { isTerminated } from "../../src/sync/precheck.js";
import { closeMatch, closeNameFinder, type CloseReason, type NamedPerson } from "./close-names.js";
import { linkBlockOf, norm, type LinkBlock } from "./preflight.js";

export interface LinkCtUser {
  ctUserId: number;
  firstName: string;
  lastName: string;
  email: string | null;
  /** The Payroll ID the sync would use for them: the userId, or the copied field (ADR-0011). */
  payrollId: string;
  /**
   * Their EH Employee ID hint (#226): the EH Employee ID a client's
   * Connecteam field holds for them. It only suggests a link or confirms one.
   */
  ehEmployeeIdHint?: string;
  /** Compared in memory for a close name (#311): never shown or saved. */
  mobile?: string | null;
}

export interface LinkEhEmployee {
  /** As D1 stores it: a string. */
  id: string;
  firstName: string;
  surname: string;
  email: string | null;
  externalId: string | null;
  status?: string;
  preferredName?: string | null;
  /** Compared in memory for a close name (#311): never shown or saved. */
  mobile?: string | null;
}

export type LinkAssignment = Pick<OnboardingAssignment, "userId" | "status" | "isWaitingApproval">;

/** The `employee_map` columns the link list needs. */
export interface LinkMapRow {
  ctUserId: number;
  ehEmployeeId: string | null;
  lastOutcome: string | null;
}

/** A `pending_link` row: a NULL `ehEmployeeId` is "New hire, not this person". */
export interface LinkPendingRow {
  ctUserId: number;
  ehEmployeeId: string | null;
  /** False for a pair confirmed before Baselines were stored with it (#230): a re-run gives it one. */
  hasBaseline?: boolean;
  /** When the admin confirmed it, epoch ms. */
  confirmedAt?: number;
  /** The EH External ID the admin saw when they chose to replace it (#226). */
  externalIdToReplace?: string;
}

export interface LinkListInput {
  /** Every active Connecteam user, synced ones too: their Payroll IDs mark EH records as linked elsewhere. */
  ctUsers: readonly LinkCtUser[];
  ehEmployees: readonly LinkEhEmployee[];
  assignments: readonly LinkAssignment[];
  employeeMap: readonly LinkMapRow[];
  pendingLinks: readonly LinkPendingRow[];
  /** A Held employee's candidate EH ids, from their `existing_match` detail. */
  heldCandidates: ReadonlyMap<number, readonly string[]>;
  /** People an earlier save left undecided (#264). */
  undecided?: ReadonlySet<number>;
  /** People an earlier save marked "don't link" while flagged (#264). */
  dontLink?: ReadonlySet<number>;
  /** People the admin left out of the sync one by one (#312): not on the list, so not asked about. */
  notIncluded?: ReadonlySet<number>;
  /** The list was finished once with everyone asked about (#311): someone not found who isn't marked since joined later. */
  listDone?: boolean;
}

export type LinkRowKind = "matched" | "choice" | "newHire" | "alreadySynced" | "taken" | "held" | "onLinkList";

/** Why a candidate needs the admin's choice instead of being proposed. */
export type ChoiceReason =
  | "nameDiffers"
  | "sameEmailSeveral"
  | "nameOnly"
  | "hasPayrollId"
  | "terminated"
  | "linkedElsewhere"
  | "goneFromEh"
  | "payrollIdShared"
  /** Found only by their EH Employee ID hint (#226): a suggestion, never a match. */
  | "hintOnly"
  /** Found only by a close name (#311): a suggestion, never a match. */
  | CloseReason;

export interface LinkCandidate {
  ehEmployeeId: string;
  reasons: ChoiceReason[];
  /** The Payroll ID EH already holds, shown so the admin knows what a link would overwrite. */
  payrollId?: string;
  /** The Connecteam user this EH employee already belongs to. */
  linkedTo?: number;
}

/** Where the person's onboarding pack is, for the Pack column (#134). */
export type PackStatus = "notAssigned" | "inProgress" | "readyForReview" | "approvedNotSynced";

export interface LinkRow {
  ctUserId: number;
  kind: LinkRowKind;
  /** The EH employee id proposed (matched) or already on the Link list (onLinkList; null there is "New hire, not this person"). */
  suggestion: string | null;
  /** The EH employees the admin chooses between, or the one a Link-list row points at, re-checked. */
  candidates: LinkCandidate[];
  /** A Held employee, someone left undecided, or someone with no match or a close name, also offers "New hire". */
  newHireChoice?: true;
  /** Nobody in EH matches, and the admin hasn't yet said they're new (#311). */
  unasked?: true;
  /** An earlier save left them undecided (#264): they need a decision, whatever matches them now. */
  undecided?: true;
  /** An earlier save marked them "don't link" (#264): decided, unless the check has Held them since. */
  dontLink?: true;
  pack: PackStatus;
  /**
   * A saved link the link step would refuse, by preflight's own
   * check (#225), leaving out any replace chosen (#226): whether one goes
   * through needs the Pre-create check keys, which the screen compares.
   */
  wouldBlock?: LinkBlock;
  /** The EH employee it's matched or linked to is the one their EH Employee ID hint names (#226). */
  hintAgrees?: true;
  /** A Link-list row: whether its Baseline was taken when it was confirmed (#230), and when that was. */
  saved?: { hasBaseline: boolean; confirmedAt?: number; externalIdToReplace?: string };
}

export interface LinkList {
  rows: LinkRow[];
  /** EH employees no Connecteam user matched: shown as a count only. */
  ignoredEhCount: number;
  /**
   * EH employees that already belong to a Connecteam user: in `employee_map`,
   * or carrying their Payroll ID. Nobody else can be linked to them.
   */
  ehOwners: ReadonlyMap<string, number>;
}

const PACK_ORDER: readonly PackStatus[] = ["notAssigned", "inProgress", "readyForReview", "approvedNotSynced"];

/** CONTEXT.md "Onboarding pack": waiting for approval is still `in_progress`; `completed` is approved. */
function packOf(a: LinkAssignment): PackStatus {
  if (a.status === "completed") return "approvedNotSynced";
  return a.isWaitingApproval ? "readyForReview" : "inProgress";
}

/** A full name to compare on, or null when either part is blank: a blank name never agrees. */
function nameKey(first: string, last: string): string | null {
  const f = norm(first);
  const l = norm(last);
  return f && l ? `${f}\u0000${l}` : null;
}

function sameName(u: LinkCtUser, e: LinkEhEmployee): boolean {
  const key = nameKey(u.firstName, u.lastName);
  return key !== null && key === nameKey(e.firstName, e.surname);
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  map.set(key, [...(map.get(key) ?? []), value]);
}

/** Lookups built once from the input, so each row is classified without rescanning it. */
interface Index {
  input: LinkListInput;
  ehById: Map<string, LinkEhEmployee>;
  ehByPayrollId: Map<string, LinkEhEmployee>;
  ehByEmail: Map<string, LinkEhEmployee[]>;
  ehByName: Map<string, LinkEhEmployee[]>;
  ctByPayrollId: Map<string, number[]>;
  ctPerEmail: Map<string, number>;
  /** An EH employee already in employee_map belongs to that user, even one no longer active. */
  ctByEhId: Map<string, number>;
  held: Set<number>;
  onLinkList: Map<number, string | null>;
  pending: Map<number, LinkPendingRow>;
  closeNames: (who: NamedPerson) => { person: LinkEhEmployee; reason: CloseReason }[];
}

function indexInput(input: LinkListInput): Index {
  const ctByPayrollId = new Map<string, number[]>();
  const ctPerEmail = new Map<string, number>();
  for (const u of input.ctUsers) {
    push(ctByPayrollId, u.payrollId.trim(), u.ctUserId);
    const email = norm(u.email);
    if (email) ctPerEmail.set(email, (ctPerEmail.get(email) ?? 0) + 1);
  }
  const ehByPayrollId = new Map<string, LinkEhEmployee>();
  const ehByEmail = new Map<string, LinkEhEmployee[]>();
  const ehByName = new Map<string, LinkEhEmployee[]>();
  for (const e of input.ehEmployees) {
    const id = e.externalId?.trim();
    if (id) ehByPayrollId.set(id, e);
    const email = norm(e.email);
    if (email) push(ehByEmail, email, e);
    const name = nameKey(e.firstName, e.surname);
    if (name) push(ehByName, name, e);
  }
  return {
    input,
    ehById: new Map(input.ehEmployees.map((e) => [e.id, e])),
    ehByPayrollId,
    ehByEmail,
    ehByName,
    ctByPayrollId,
    ctPerEmail,
    ctByEhId: new Map(input.employeeMap.flatMap((m) => (m.ehEmployeeId ? [[m.ehEmployeeId, m.ctUserId] as const] : []))),
    held: new Set(input.employeeMap.filter((m) => m.lastOutcome === "existing_match").map((m) => m.ctUserId)),
    onLinkList: new Map(input.pendingLinks.map((p) => [p.ctUserId, p.ehEmployeeId])),
    pending: new Map(input.pendingLinks.map((p) => [p.ctUserId, p])),
    closeNames: closeNameFinder(input.ehEmployees),
  };
}

/** Who an EH employee belongs to: their `employee_map` row, or the one user holding its Payroll ID. */
interface Ownership {
  owner: number | undefined;
  payrollId: string | undefined;
  /** Every Connecteam user holding that Payroll ID. */
  holders: readonly number[];
}

function ownership(ix: Index, e: LinkEhEmployee): Ownership {
  const payrollId = e.externalId?.trim() || undefined;
  const holders = payrollId ? (ix.ctByPayrollId.get(payrollId) ?? []) : [];
  return { owner: ix.ctByEhId.get(e.id) ?? (holders.length === 1 ? holders[0] : undefined), payrollId, holders };
}

/** One EH employee as a candidate for `forUser`, with what EH says about them added to the match reasons. */
function candidateFor(ix: Index, e: LinkEhEmployee, forUser: number, matchReasons: readonly ChoiceReason[]): LinkCandidate {
  const reasons = isTerminated(e) ? [...matchReasons, "terminated" as const] : [...matchReasons];
  const ehEmployeeId = e.id;
  const { owner, payrollId, holders } = ownership(ix, e);
  if (owner !== undefined && owner !== forUser) return { ehEmployeeId, reasons: [...reasons, "linkedElsewhere"], linkedTo: owner };
  // Their own Payroll ID is nothing a link would overwrite.
  if (!payrollId || owner === forUser) return { ehEmployeeId, reasons };
  // Several Connecteam users hold this ID: fix it in Connecteam first (ADR-0011).
  if (holders.length > 1) return { ehEmployeeId, reasons: [...reasons, "payrollIdShared"], payrollId };
  return { ehEmployeeId, reasons: [...reasons, "hasPayrollId"], payrollId };
}

/** An EH employee named by an earlier run or the Pre-create check, re-checked for `forUser` now. */
function recheck(ix: Index, id: string, forUser: number): LinkCandidate {
  const e = ix.ehById.get(id);
  return e ? candidateFor(ix, e, forUser, []) : { ehEmployeeId: id, reasons: ["goneFromEh"] };
}

/**
 * The EH employee their EH Employee ID hint names (#226), as a suggestion
 * only (`hintOnly`), unless it's one of `already` found some other way.
 */
function hintedCandidate(ix: Index, u: LinkCtUser, already: readonly string[]): LinkCandidate[] {
  const e = u.ehEmployeeIdHint ? ix.ehById.get(u.ehEmployeeIdHint.trim()) : undefined;
  return e && !already.includes(e.id) ? [candidateFor(ix, e, u.ctUserId, ["hintOnly"])] : [];
}

const namedPerson = (u: LinkCtUser): NamedPerson => ({ firstName: u.firstName, surname: u.lastName, mobile: u.mobile ?? null });

/** Most close names offered: enough to spot someone, and few enough to pick by number. */
const MAX_CLOSE_NAMES = 5;
const CLOSE: readonly ChoiceReason[] = ["closeName", "sameMobile"];

/** EH employees with a close name (#311), not one of `already` and not someone else's. */
function closeCandidates(ix: Index, u: LinkCtUser, already: ReadonlySet<string>): LinkCandidate[] {
  return ix
    .closeNames(namedPerson(u))
    .filter(({ person }) => !already.has(person.id))
    .map(({ person, reason }) => candidateFor(ix, person, u.ctUserId, [reason]))
    .filter((c) => !c.reasons.includes("linkedElsewhere"))
    .slice(0, MAX_CLOSE_NAMES);
}

/** Everyone in EH who could be this person: by email, by name alone, by their EH Employee ID hint, by a Payroll ID they share, or by a close name. */
function matchCandidates(ix: Index, u: LinkCtUser, sharedIdRecord: LinkEhEmployee | undefined): LinkCandidate[] {
  const email = norm(u.email);
  const sameEmail = email ? (ix.ehByEmail.get(email) ?? []) : [];
  const several = sameEmail.length > 1 || (ix.ctPerEmail.get(email) ?? 0) > 1;
  const byEmail = sameEmail.map((e) =>
    candidateFor(ix, e, u.ctUserId, [...(sameName(u, e) ? [] : ["nameDiffers" as const]), ...(several ? ["sameEmailSeveral" as const] : [])]),
  );
  // Their EH Employee ID hint (#226): a suggestion just below an email match.
  const byHint = hintedCandidate(ix, u, sameEmail.map((e) => e.id));
  const hinted = byHint.length ? ix.ehById.get(byHint[0]!.ehEmployeeId) : undefined;
  const name = nameKey(u.firstName, u.lastName);
  const byNameOnly = (name ? (ix.ehByName.get(name) ?? []) : [])
    .filter((e) => !sameEmail.includes(e) && e !== hinted)
    .map((e) => candidateFor(ix, e, u.ctUserId, ["nameOnly"]))
    // A name alone isn't a hit (#134): someone else's record is no reason to stop a new hire.
    .filter((c) => !c.reasons.includes("linkedElsewhere"));
  const seen = new Set([...byEmail, ...byHint, ...byNameOnly].map((c) => c.ehEmployeeId));
  const bySharedId = sharedIdRecord && !seen.has(sharedIdRecord.id) ? [candidateFor(ix, sharedIdRecord, u.ctUserId, [])] : [];
  // Not once the email agrees and the name is the same or close: that's them, whoever else has a close name.
  const isThem = (e: LinkEhEmployee) => sameName(u, e) || closeMatch(namedPerson(u), e) !== null;
  const byClose = sameEmail.some(isThem) ? [] : closeCandidates(ix, u, new Set([...seen, ...bySharedId.map((c) => c.ehEmployeeId)]));
  return [...byEmail, ...byHint, ...byNameOnly, ...bySharedId, ...byClose];
}

/** The row for one Connecteam user not yet synced, in precedence order. */
function classify(ix: Index, u: LinkCtUser): Omit<LinkRow, "pack"> {
  const { ctUserId } = u;
  /** What an earlier save left them as: an undecided person's row asks for a decision again. */
  const earlier: Pick<LinkRow, "undecided" | "newHireChoice" | "dontLink"> = {
    ...(ix.input.undecided?.has(ctUserId) ? { undecided: true, newHireChoice: true } : {}),
    ...(ix.input.dontLink?.has(ctUserId) ? { dontLink: true } : {}),
  };
  if (ix.onLinkList.has(ctUserId)) {
    const id = ix.onLinkList.get(ctUserId) ?? null;
    const p = ix.pending.get(ctUserId)!;
    const saved = {
      hasBaseline: p.hasBaseline === true,
      ...(p.confirmedAt === undefined ? {} : { confirmedAt: p.confirmedAt }),
      ...(p.externalIdToReplace ? { externalIdToReplace: p.externalIdToReplace } : {}),
    };
    const row = { ctUserId, kind: "onLinkList" as const, suggestion: id, candidates: id ? [recheck(ix, id, ctUserId)] : [], saved };
    const wouldBlock = id && linkBlockOf({ ctUserId, target: id, payrollId: u.payrollId.trim(), eh: ix.input.ehEmployees, ownerOf: ix.ctByEhId });
    return wouldBlock ? { ...row, wouldBlock } : row;
  }
  if (ix.held.has(ctUserId)) {
    const found = ix.input.heldCandidates.get(ctUserId) ?? [];
    // Held for being left undecided, the check may have found nobody: who this
    // stage suggested then is what the admin has to decide on.
    const suggested = earlier.undecided ? matchCandidates(ix, u, undefined).filter((c) => !found.includes(c.ehEmployeeId)) : hintedCandidate(ix, u, found);
    const candidates = [...found.map((id) => recheck(ix, id, ctUserId)), ...suggested];
    return { ctUserId, kind: "held", suggestion: null, candidates, ...earlier, newHireChoice: true };
  }

  const payrollId = u.payrollId.trim();
  const own = ix.ehByPayrollId.get(payrollId);
  const idShared = (ix.ctByPayrollId.get(payrollId)?.length ?? 0) > 1;
  if (own && !idShared) return { ctUserId, kind: "alreadySynced", suggestion: own.id, candidates: [] };

  const candidates = matchCandidates(ix, u, idShared ? own : undefined);
  const [first] = candidates;
  if (!first) {
    const unasked = !ix.input.listDone && !earlier.undecided && !earlier.dontLink;
    return { ctUserId, kind: "newHire", suggestion: null, candidates, ...earlier, ...(unasked ? { unasked: true, newHireChoice: true } : {}) };
  }
  if (candidates.every((c) => c.reasons.includes("linkedElsewhere"))) {
    return { ctUserId, kind: "taken", suggestion: null, candidates, ...earlier };
  }
  // Never for someone left undecided or marked "don't link": their match may have been moved to someone else's row.
  if (candidates.length === 1 && first.reasons.length === 0 && !earlier.undecided && !earlier.dontLink) {
    return { ctUserId, kind: "matched", suggestion: first.ehEmployeeId, candidates: [] };
  }
  // Beside a close name, "new hire" is as likely an answer, and a second choice means Enter alone can't link one.
  const hasClose = candidates.some((c) => c.reasons.some((x) => CLOSE.includes(x)));
  return { ctUserId, kind: "choice", suggestion: null, candidates, ...earlier, ...(hasClose ? { newHireChoice: true } : {}) };
}

/** The link list's rows for everyone not already synced, plus how many EH employees nobody matched. */
export function buildLinkList(input: LinkListInput): LinkList {
  const ix = indexInput(input);

  const pack = new Map<number, PackStatus>();
  for (const a of input.assignments) {
    const p = packOf(a);
    if (PACK_ORDER.indexOf(p) > PACK_ORDER.indexOf(pack.get(a.userId) ?? "notAssigned")) pack.set(a.userId, p);
  }

  const synced = new Set(input.employeeMap.filter((m) => m.ehEmployeeId).map((m) => m.ctUserId));
  const rows = input.ctUsers
    .filter((u) => !synced.has(u.ctUserId) && !input.notIncluded?.has(u.ctUserId))
    .map((u): LinkRow => {
      const row = classify(ix, u);
      const agrees = u.ehEmployeeIdHint !== undefined && row.suggestion !== null && row.suggestion === u.ehEmployeeIdHint.trim();
      return { ...row, ...(agrees ? { hintAgrees: true as const } : {}), pack: pack.get(u.ctUserId) ?? "notAssigned" };
    });

  const active = new Set(input.ctUsers.map((u) => u.ctUserId));
  const touched = new Set(input.employeeMap.flatMap((m) => (m.ehEmployeeId && active.has(m.ctUserId) ? [m.ehEmployeeId] : [])));
  for (const r of rows) {
    if (r.suggestion) touched.add(r.suggestion);
    for (const c of r.candidates) touched.add(c.ehEmployeeId);
  }
  const ehOwners = new Map(
    input.ehEmployees.flatMap((e) => {
      const { owner } = ownership(ix, e);
      return owner === undefined ? [] : [[e.id, owner] as const];
    }),
  );
  return { rows, ignoredEhCount: input.ehEmployees.filter((e) => !touched.has(e.id)).length, ehOwners };
}
