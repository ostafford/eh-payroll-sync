/**
 * The link stage's full-screen list (#154, variant E of #137): the state the
 * keys change and the frame drawn from it. Pure - the script owns the terminal
 * (raw mode, the alternate screen) and feeds keys in.
 */
import { ansiParts, palette, stripAnsi, visibleWidth, wrap, type Palette } from "./terminal-text.js";
import type { LinkAnswer } from "./link-answers.js";
import type { LinkDecision } from "./link-changes.js";
import type { DifferingDetail } from "./link-details.js";
import { payrollIdKey } from "./preflight.js";
import type { PayrollIdSource } from "../../src/mapping/schema.js";
import type { MatchKey } from "../../src/sync/precheck.js";
import type { ChoiceReason, LinkCandidate, LinkCtUser, LinkEhEmployee, LinkList, LinkListInput, LinkRow, PackStatus } from "./link-list.js";

export interface LinkScreenPeople {
  ct: ReadonlyMap<number, LinkCtUser>;
  eh: ReadonlyMap<string, LinkEhEmployee>;
}

/** The people the screen shows, by id, from the link list's input. */
export function linkScreenPeople(input: Pick<LinkListInput, "ctUsers" | "ehEmployees">): LinkScreenPeople {
  return {
    ct: new Map(input.ctUsers.map((u) => [u.ctUserId, u])),
    eh: new Map(input.ehEmployees.map((e) => [e.id, e])),
  };
}

/** The terminal the frame is drawn for. */
export interface LinkScreenSize {
  columns: number;
  rows: number;
  color: boolean;
  /** The terminal's background, when it says (COLORFGBG): the highlight bar is black only on a light one. */
  background?: "light" | "dark";
}

/** What the screen can ask beyond the list itself. */
export interface LinkScreenOptions {
  /** Where the Payroll ID comes from, named in the header (#259). Without it, the header leaves it out. */
  payrollIdFrom?: PayrollIdSource;
  /**
   * The details that differ between a Connecteam user's mapped pack and an EH
   * employee's record, by name (#225). Without it, no details are compared.
   */
  details?(ctUserId: number, ehEmployeeId: string): readonly DifferingDetail[];
  /**
   * Which Pre-create check keys (email, TFN, name + date of birth) agree and
   * differ between a pair, compared in memory (#226): a replace needs one
   * that agrees. Names only, never a value. Without it, no replace is offered.
   */
  checks?(ctUserId: number, ehEmployeeId: string): { agree: readonly MatchKey[]; differs: readonly MatchKey[] };
  /** Connecteam users the field map leaves out of the sync: never created, so never counted or named as new hires (#264). */
  leftOut?: ReadonlySet<number>;
  /** Answers saved on a run that wasn't finished (#311): each still possible is put back. */
  answers?: readonly LinkAnswer[];
}

/** A keypress as readline's `keypress` event gives it. */
export interface LinkKey {
  name?: string;
  ctrl?: boolean;
}

/** The reasons that stop a link outright: the EH employee is someone else's, or gone. */
const UNLINKABLE: readonly ChoiceReason[] = ["linkedElsewhere", "goneFromEh"];
/** A candidate the admin can link. */
const linkable = (c: LinkCandidate) => !c.reasons.some((x) => UNLINKABLE.includes(x));

/** A link saved on an earlier run that can no longer be made: its EH employee is someone else's, or gone. */
const savedButUnlinkable = (r: LinkRow) => r.kind === "onLinkList" && r.candidates.some((c) => !linkable(c));

/**
 * The link a row has before the admin touches it: its match, or what an
 * earlier run saved - unless that can no longer be made, when it comes off.
 */
function proposed(r: LinkRow): LinkDecision {
  if (r.kind === "matched" || (r.kind === "onLinkList" && !savedButUnlinkable(r))) {
    return { ctUserId: r.ctUserId, onList: true, ehEmployeeId: r.suggestion };
  }
  return { ctUserId: r.ctUserId, onList: false };
}

/** What a row's number keys pick, in order: null is "New hire, not this person". */
function choicesOf(r: LinkRow): (LinkCandidate | null)[] {
  return [...r.candidates.filter(linkable), ...(r.newHireChoice ? [null] : [])];
}

const SEARCH_HITS = 8;
/** Rows PgUp / PgDn move. */
const PAGE = 10;
/** The list's email column: up to 34, down to 12 to leave room for Status (the panel shows emails in full). */
const EMAIL_W = { max: 34, min: 12 };
const PACK_W = 20;

/** Most urgent first: approved syncs at the next sweep, ready for review is next. */
const PACK_URGENCY: readonly PackStatus[] = ["approvedNotSynced", "readyForReview", "inProgress", "notAssigned"];

const PACK_LABEL: Record<PackStatus, string> = {
  notAssigned: "Not assigned",
  inProgress: "In progress",
  readyForReview: "Ready for review",
  approvedNotSynced: "Approved, not synced",
};

const REASON: Record<ChoiceReason, string> = {
  nameDiffers: "name differs",
  sameEmailSeveral: "same email on several records",
  nameOnly: "same name only",
  hasPayrollId: "already has a Payroll ID",
  terminated: "terminated in EH",
  linkedElsewhere: "linked to someone else",
  goneFromEh: "no longer in EH",
  payrollIdShared: "Payroll ID shared in Connecteam",
  hintOnly: "EH Employee ID hint only",
  closeName: "similar name",
  sameMobile: "similar first name, same mobile",
};

const pad = (s: string, w: number) => s + " ".repeat(Math.max(0, w - visibleWidth(s)));
const cut = (s: string, w: number) => (s.length > w ? `${s.slice(0, w - 1)}…` : s);

/** A line cut to `w` visible characters, colour codes kept intact and closed. */
function fit(s: string, w: number): string {
  if (visibleWidth(s) <= w) return s;
  let out = "";
  let seen = 0;
  for (const part of ansiParts(s)) {
    if (part.startsWith("\u001b")) out += part;
    else {
      out += part.slice(0, Math.max(0, w - 1 - seen));
      seen += part.length;
      if (seen >= w - 1) break;
    }
  }
  return `${out}…${s.includes("\u001b") ? "\u001b[0m" : ""}`;
}

const fullName = (first: string, last: string) => `${first} ${last}`.trim();

/** The day a pair was confirmed, as the admin's terminal reads it: "10 Nov 2026". */
const confirmedOn = (ms: number) => new Date(ms).toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric" });

/** One row of the Edit pop-up: keep or replace the External ID (#226), or one detail's Keep EH's / Use Connecteam's. */
type EditOption =
  | { kind: "replace"; replace: boolean }
  /** An External ID that can't be replaced (#222 item 5): leave the link blocked, don't link, or pick another EH employee. */
  | { kind: "cantReplace"; choice: "held" | "unlink" | "repick" }
  | { kind: "detail"; unit: string; use: boolean };

/** The Pre-create check keys, as the can't-replace section names them. */
const CHECK_NAME: Record<MatchKey, string> = { email: "Email", tfn: "TFN", nameDob: "Name + date of birth" };

/** A pop-up's line: text, or text drawn as the full-width highlight bar. */
type Body = string | { text: string; bar: boolean };

/**
 * The highlight bar (#222): a fixed bar with bright white bold text, the
 * marks on it kept in their meaning colours. Black on a light terminal (the
 * developer's pick), grey on a dark one or one that doesn't say. Without
 * colour, the ▶ / > pointer is the cue.
 */
const BAR = { light: "\u001b[1;97;40m", dark: "\u001b[1;97;100m" } as const;
const BAR_MARKS: Record<string, string> = { "▶": "96", "●": "96", "○": "37", "✓": "92", "⚠": "93", "✗": "91" };
/**
 * `s` as the highlight bar, `w` wide. A black bar can't be seen on a dark
 * terminal, and most terminals don't say which they are, so it's grey
 * (which reads on either) unless the terminal reports a light background.
 */
function highlight(s: string, w: number, size: Pick<LinkScreenSize, "color" | "background">): string {
  if (!size.color) return pad(s, w);
  const text = pad(stripAnsi(s), w).replace(/[▶●○✓⚠✗]/g, (m) => `\u001b[${BAR_MARKS[m]}m${m}\u001b[97m`);
  return `${BAR[size.background === "light" ? "light" : "dark"]}${text}\u001b[0m`;
}

/** A bordered box: a title on the top edge, the body, and an optional footer under a rule. */
function box(p: Palette, size: Pick<LinkScreenSize, "color" | "background">, title: string, body: readonly Body[], footer: readonly string[] = [], minW = 0): string[] {
  const B = size.color
    ? { tl: "┌", tr: "┐", bl: "└", br: "┘", h: "─", v: "│", ml: "├", mr: "┤" }
    : { tl: "+", tr: "+", bl: "+", br: "+", h: "-", v: "|", ml: "+", mr: "+" };
  const textOf = (l: Body) => (typeof l === "string" ? l : l.text);
  const inner = Math.max(minW, visibleWidth(title) + 4, ...[...body, ...footer].map((l) => visibleWidth(textOf(l)) + 4));
  const line = (l: Body) =>
    typeof l !== "string" && l.bar ? `${FOCUS}${B.v} ${highlight(` ${l.text}`, inner - 2, size)} ${B.v}` : `${B.v}  ${pad(textOf(l), inner - 4)}  ${B.v}`;
  const t = ` ${p.bold(title)} `;
  return [
    `${B.tl}${B.h}${t}${B.h.repeat(Math.max(0, inner - 1 - visibleWidth(t)))}${B.tr}`,
    ...body.map(line),
    ...(footer.length ? [`${B.ml}${B.h.repeat(inner)}${B.mr}`, ...footer.map(line)] : []),
    `${B.bl}${B.h.repeat(inner)}${B.br}`,
  ];
}

/**
 * Marks the line the highlight bar is on, so a tall pop-up scrolls to keep it
 * in view. A no-op colour code, so it has no width; taken out before drawing.
 */
const FOCUS = "\u001b[29m";

/** Where a pop-up with no bar to follow is scrolled to, and how far a page goes. Kept in range as it's drawn. */
interface Scroll {
  top: number;
  page: number;
}

/**
 * A pop-up cut to the terminal's height: its title edge and its last
 * `footer` lines (the keys) stay, and the lines between scroll to keep the
 * bar in view, or to `scroll`, with "↑ n more" / "↓ n more" where lines are hidden.
 */
function scrolled(pop: readonly string[], rows: number, footer: number, size: LinkScreenSize, scroll?: Scroll): string[] {
  if (pop.length <= rows) return [...pop];
  const p = palette(size.color);
  const v = size.color ? "│" : "|";
  const inner = visibleWidth(pop[0]!) - 2;
  const more = (s: string) => `${v}  ${pad(p.dim(s), inner - 4)}  ${v}`;
  const middle = pop.slice(1, pop.length - footer);
  const h = Math.max(1, rows - 1 - footer);
  const focus = Math.max(0, middle.findIndex((l) => l.includes(FOCUS)));
  const start = Math.max(0, Math.min(middle.length - h, scroll ? scroll.top : focus - Math.floor(h / 2)));
  // A page is two short of the height: "↑ n more" and "↓ n more" each cover a line.
  if (scroll) [scroll.top, scroll.page] = [start, Math.max(1, h - 2)];
  const shown = middle.slice(start, start + h);
  if (start > 0) shown[0] = more(`↑ ${start + 1} more`);
  const below = middle.length - (start + h);
  if (below > 0) shown[shown.length - 1] = more(`↓ ${below + 1} more`);
  return [pop[0]!, ...shown, ...pop.slice(pop.length - footer)];
}

/** A pop-up laid over the screen, centred, with everything behind it dimmed. */
function overlay(screen: readonly string[], tall: readonly string[], size: LinkScreenSize, footer = 3, scroll?: Scroll): string[] {
  const p = palette(size.color);
  const pop = scrolled(tall, size.rows, footer, size, scroll).map((l) => l.split(FOCUS).join(""));
  const out = screen.map((l) => p.dim(stripAnsi(l)));
  while (out.length < size.rows) out.push("");
  const top = Math.max(0, Math.floor((size.rows - pop.length) / 2));
  const left = " ".repeat(Math.max(0, Math.floor((size.columns - visibleWidth(pop[0] ?? "")) / 2)));
  pop.forEach((l, k) => {
    if (top + k < out.length) out[top + k] = fit(left + l, size.columns);
  });
  return out.slice(0, size.rows);
}

/** The header's line naming what matches people (#259), `w` wide: a long field name is cut, never what follows it. */
function matchingOn(from: PayrollIdSource, p: Palette, w: number): string {
  const line = (key: string) => `${p.bold("Matching on:")} ${p.ct(key)} → ${p.eh("EH External ID")}`;
  if (from === "userId") return line("Connecteam User ID");
  const named = line(from.name ? `"${cut(from.name, Math.max(1, w - visibleWidth(line('""'))))}"` : `Connecteam field ${from.customFieldId}`);
  const ifBlank = p.dim(" (User ID if blank)");
  return visibleWidth(named + ifBlank) <= w ? named + ifBlank : named;
}

export function createLinkScreen(list: LinkList, people: LinkScreenPeople, options: LinkScreenOptions = {}) {
  const { rows } = list;
  const matchLine = (p: Palette, w: number): string[] => (options.payrollIdFrom === undefined ? [] : [matchingOn(options.payrollIdFrom, p, w)]);
  /** What the admin chose, by row index; a row not here keeps its proposal. */
  const chosen = new Map<number, LinkDecision>(
    // "Don't link" from an earlier save still stands (#264), until `u`. Not once the check has Held them: that's new.
    rows.flatMap((r, i) => (r.dontLink && (r.kind === "choice" || r.kind === "taken") ? [[i, { ctUserId: r.ctUserId, onList: false }] as const] : [])),
  );
  /** Rows whose link the admin moved to another row, with what `u` on that row puts back. */
  const movedTo = new Map<number, { to: number; ehEmployeeId: string; was: LinkDecision | undefined; wasInReview: boolean }>();
  /** An EH employee linked to another row, waiting on a second Enter to move here. */
  let pendingMove: string | null = null;
  let cursor = 0;
  /** The first list row on screen. */
  let top = 0;
  let showAll = false;
  let confirming = false;
  /** How far down the "Save these links?" pop-up is: its list of names can be long (#264). */
  let saveScroll: Scroll = { top: 0, page: 1 };
  let searching = false;
  let query = "";
  let hits: string[] = [];
  let hit = 0;

  let byPack = false;

  /** The Edit pop-up (#225): the row it's for, the option under the bar, and a replace waiting on y / n (#226). */
  let editing: { i: number; at: number; confirming?: true } | null = null;
  /** Rows the admin chose Link and replace External ID for, or chose to keep it: absent keeps what was saved (#226). */
  const replaceChoice = new Map<number, boolean>();
  /** Units picked Use Connecteam's, by row. */
  const picks = new Map<number, Set<string>>();
  /** Rows with a pick made in the Edit pop-up this run: their Baseline is taken again. */
  const edited = new Set<number>();
  /** Rows whose Edit pop-up was opened: reviewed. */
  const opened = new Set<number>();

  /** The admin's answers couldn't be saved just now (#311): said on screen until they are. */
  let saveFailed = false;

  const visible = () => {
    const v = showAll ? rows.map((_, i) => i) : [...review].sort((a, b) => a - b);
    return byPack ? v.sort((a, b) => PACK_URGENCY.indexOf(rows[a]!.pack) - PACK_URGENCY.indexOf(rows[b]!.pack) || a - b) : v;
  };
  const nextUnreviewed = () => {
    const v = visible();
    for (let k = 1; k <= v.length; k++) {
      const j = (cursor + k) % v.length;
      if (!isReviewed(v[j]!)) return j;
    }
    return Math.min(cursor + 1, v.length - 1);
  };
  /** The link a row will save: the admin's choice, else off once its link moved to another row, else its proposal. */
  const linkDecision = (i: number): LinkDecision =>
    chosen.get(i) ?? (movedTo.has(i) ? { ctUserId: rows[i]!.ctUserId, onList: false } : proposed(rows[i]!));
  /** What a row will save: its link, with the Edit pop-up's picks once any were made. */
  const decision = (i: number): LinkDecision => {
    const d = linkDecision(i);
    if (!d.onList || d.ehEmployeeId === null) return d;
    const theirs = willReplace(i) ? theirExternalId(d.ehEmployeeId) : null;
    return {
      ...d,
      ...(edited.has(i) ? { details: { useConnecteam: sentFromConnecteam(i).map((x) => x.unit) } } : {}),
      ...(theirs ? { externalIdToReplace: theirs } : {}),
    };
  };
  /** EH's External ID on an EH employee, or null when blank. */
  const theirExternalId = (ehEmployeeId: string): string | null => people.eh.get(ehEmployeeId)?.externalId?.trim() || null;
  /** A check agrees with row i's EH employee, so its External ID can be replaced (#226). */
  const canReplace = (i: number): boolean => {
    const eh = linkedEh(i);
    return eh !== null && options.checks !== undefined && options.checks(rows[i]!.ctUserId, eh).agree.length > 0;
  };
  /**
   * Row i's External ID is replaced at the link: chosen now, or saved so
   * while EH still holds the value the admin saw then.
   */
  const willReplace = (i: number): boolean => {
    const eh = linkedEh(i);
    if (eh === null || externalIdOf(i, eh) !== "differs" || !canReplace(i)) return false;
    const now = replaceChoice.get(i);
    if (now !== undefined) return now;
    const r = rows[i]!;
    return r.saved?.externalIdToReplace !== undefined && linkedEh(i) === r.suggestion && r.saved.externalIdToReplace === theirExternalId(eh);
  };
  /** The EH employee row i will be linked to, or null. */
  const linkedEh = (i: number): string | null => {
    const d = linkDecision(i);
    return d.onList ? d.ehEmployeeId : null;
  };
  /** Row i's differing details picked Use Connecteam's, in the order they're listed. */
  const sentFromConnecteam = (i: number): readonly DifferingDetail[] => detailsOf(i).filter((d) => picks.get(i)?.has(d.unit));
  /** The details that differ for row i and the EH employee it's linked to. */
  const detailsOf = (i: number): readonly DifferingDetail[] => {
    const eh = linkedEh(i);
    return eh === null || !options.details ? [] : options.details(rows[i]!.ctUserId, eh);
  };
  /** EH's External ID on that EH employee against row i's Payroll ID, as EH compares them. */
  const externalIdOf = (i: number, ehEmployeeId: string): "blank" | "matches" | "differs" => {
    const theirs = people.eh.get(ehEmployeeId)?.externalId?.trim() ?? "";
    if (!theirs) return "blank";
    const ours = people.ct.get(rows[i]!.ctUserId)?.payrollId ?? String(rows[i]!.ctUserId);
    return payrollIdKey(theirs) === payrollIdKey(ours.trim()) ? "matches" : "differs";
  };
  /** The EH employees two or more rows are linked to, with those rows (#311): a save can't go through with any. */
  const clashes = (): Map<string, number[]> => {
    const byEh = new Map<string, number[]>();
    rows.forEach((_, i) => {
      const eh = linkedEh(i);
      if (eh !== null) byEh.set(eh, [...(byEh.get(eh) ?? []), i]);
    });
    return new Map([...byEh].filter(([, who]) => who.length > 1));
  };
  /** The rows linked to the same EH employee as row i. */
  const clashesWith = (i: number): number[] => (clashes().get(linkedEh(i) ?? "") ?? []).filter((j) => j !== i);
  /** Nobody in EH matches and the admin is asked: only a link or "new hire" settles it, as "don't link" would leave them to be created (#311). */
  const mustSayNew = (i: number) => rows[i]!.kind === "newHire" && rows[i]!.newHireChoice === true;
  /** A pair whose details differ and whose choices weren't made with a Baseline yet. */
  const detailsUnchosen = (i: number) => detailsOf(i).length > 0 && rows[i]!.saved?.hasBaseline !== true;
  /**
   * Exactly the rows needing a decision (#224): not linked yet, a saved link
   * the link step would refuse, an External ID that doesn't match, or details
   * that differ with no choice made.
   */
  const needsReview = (i: number): boolean => {
    const r = rows[i]!;
    if (r.undecided) return true;
    if (r.kind === "choice" || r.kind === "held" || r.kind === "taken") return true;
    if (r.unasked && !isLeftOut(i)) return true;
    // Of the link step's refusals, the one nothing else here covers: a link
    // to someone else's or a gone record comes off the list, and an External
    // ID that differs is checked below, where a replace that will go through
    // needs no decision (#226).
    if (r.kind === "onLinkList" && (savedButUnlinkable(r) || r.wouldBlock === "payroll-id-elsewhere")) return true;
    const eh = linkedEh(i);
    return eh !== null && ((externalIdOf(i, eh) === "differs" && !willReplace(i)) || detailsUnchosen(i));
  };
  /** The field map leaves them out of the sync, so they're never created. */
  const isLeftOut = (i: number) => options.leftOut?.has(rows[i]!.ctUserId) === true;
  /** Rows sharing an EH employee with another: kept up to date after each key. */
  let clashing = new Set<number>();
  const review = new Set(rows.flatMap((_, i) => (needsReview(i) ? [i] : [])));
  const findClashes = () => {
    clashing = new Set([...clashes().values()].flat());
    for (const i of clashing) review.add(i);
  };
  /** Seen this run: a link chosen, or the Edit pop-up opened. Never while another row has the same EH employee. */
  const isReviewed = (i: number) => (chosen.has(i) || opened.has(i)) && !clashing.has(i);
  const reviewed = () => [...review].filter(isReviewed).length;
  /**
   * Flagged, and nothing decided: no link, no new hire and no "don't link"
   * (#264). The sync holds them on approval instead of creating them.
   */
  const isUndecided = (i: number) => review.has(i) && !chosen.has(i) && !decision(i).onList && !heldAfterDontLink(i);
  /** Marked "don't link" on an earlier save, then Held by the check, and not touched since. */
  const heldAfterDontLink = (i: number) => rows[i]!.kind === "held" && rows[i]!.dontLink === true && !chosen.has(i);
  /** "Don't link" on someone who may be in EH: approval creates them unless the check finds them. Kept for the next run (#264). */
  const isDontLink = (i: number) =>
    heldAfterDontLink(i) || (chosen.get(i)?.onList === false && rows[i]!.kind !== "newHire" && rows[i]!.kind !== "alreadySynced");
  /** Marked a new hire, or nobody in EH matches and nothing was decided. */
  const isNewHire = (i: number) => {
    const d = decision(i);
    if (isLeftOut(i)) return false;
    return d.onList ? d.ehEmployeeId === null : rows[i]!.kind === "newHire" && !chosen.has(i) && !isUndecided(i);
  };
  /** A new hire, or someone with no EH match marked "don't link": approval creates either. */
  const willBeCreated = (i: number) => isNewHire(i) || (!isLeftOut(i) && rows[i]!.kind === "newHire" && chosen.get(i)?.onList === false);

  /** A row whose pair can be edited: it's linked to an EH employee it can be linked to. */
  const canEdit = (i: number) => linkedEh(i) !== null && !savedButUnlinkable(rows[i]!);
  /**
   * The Edit pop-up's options, top to bottom: for an External ID that
   * differs, keep or replace it (#226); then Keep EH's / Use Connecteam's for
   * each differing detail.
   */
  const editOptions = (i: number): EditOption[] => {
    const eh = linkedEh(i);
    const differs = eh !== null && externalIdOf(i, eh) === "differs" && options.checks !== undefined;
    const id: EditOption[] = !differs
      ? []
      : canReplace(i)
        ? [{ kind: "replace", replace: false }, { kind: "replace", replace: true }]
        : (["held", "unlink", "repick"] as const).map((choice) => ({ kind: "cantReplace", choice }));
    return [...id, ...detailsOf(i).flatMap((d): EditOption[] => [{ kind: "detail", unit: d.unit, use: false }, { kind: "detail", unit: d.unit, use: true }])];
  };
  const openEdit = (i: number) => {
    editing = { i, at: 0 };
    opened.add(i);
  };
  /** A key while the Edit pop-up is open: ↑↓ move, Enter picks, Esc or Backspace goes back with the picks kept. */
  const editKey = (str: string | undefined, key: LinkKey) => {
    const e = editing!;
    const options = editOptions(e.i);
    // A replace is confirmed first, naming both values: y chooses it, n or Esc keeps EH's.
    if (e.confirming) {
      if (str === "y") replaceChoice.set(e.i, true);
      if (str === "y" || str === "n" || key.name === "escape" || key.name === "backspace") delete e.confirming;
      return;
    }
    if (key.name === "escape" || key.name === "backspace") editing = null;
    else if (key.name === "up") e.at = Math.max(0, e.at - 1);
    else if (key.name === "down") e.at = Math.max(0, Math.min(options.length - 1, e.at + 1));
    else if (key.name === "return") {
      const o = options[e.at];
      if (!o) return;
      if (o.kind === "replace") {
        if (o.replace) e.confirming = true;
        else replaceChoice.set(e.i, false);
        return;
      }
      if (o.kind === "cantReplace") {
        // Held is where they start: nothing to record.
        if (o.choice === "unlink") {
          chosen.set(e.i, { ctUserId: rows[e.i]!.ctUserId, onList: false });
          editing = null;
        } else if (o.choice === "repick") {
          // Back to the list's search for this row, as `/` opens it.
          editing = null;
          cursor = Math.max(0, visible().indexOf(e.i));
          [searching, query, hits, hit] = [true, "", [], 0];
        }
        return;
      }
      const set = picks.get(e.i) ?? new Set<string>();
      if (o.use) set.add(o.unit);
      else set.delete(o.unit);
      picks.set(e.i, set);
      edited.add(e.i);
    }
  };
  /** The row an EH employee is linked to now, or -1. */
  const linkedRow = (ehEmployeeId: string) =>
    rows.findIndex((_, i) => {
      const d = decision(i);
      return d.onList && d.ehEmployeeId === ehEmployeeId;
    });
  /** An EH employee who belongs to a Connecteam user other than row i's: never linkable. */
  const ownedElsewhere = (i: number, ehEmployeeId: string) => {
    const owner = list.ehOwners.get(ehEmployeeId);
    return owner !== undefined && owner !== rows[i]!.ctUserId;
  };
  /** Links row i, or asks first when the EH employee is linked to another row. False until it's done. */
  const link = (i: number, ehEmployeeId: string | null): boolean => {
    if (ehEmployeeId !== null && ownedElsewhere(i, ehEmployeeId)) return false;
    const other = ehEmployeeId === null ? -1 : linkedRow(ehEmployeeId);
    if (ehEmployeeId !== null && other >= 0 && other !== i) {
      if (pendingMove !== ehEmployeeId) {
        pendingMove = ehEmployeeId;
        return false;
      }
      movedTo.set(other, { to: i, ehEmployeeId, was: chosen.get(other), wasInReview: review.has(other) });
      chosen.delete(other);
      review.add(other);
    }
    pendingMove = null;
    chosen.set(i, { ctUserId: rows[i]!.ctUserId, onList: true, ehEmployeeId });
    if (!showAll) cursor = nextUnreviewed();
    // The pair's next step: its choices, when it has any (#225).
    if (ehEmployeeId !== null && (detailsOf(i).length || externalIdOf(i, ehEmployeeId) === "differs")) openEdit(i);
    return true;
  };

  /**
   * What the admin has answered, as `link_answer` keeps it (#311): every row
   * they linked, marked or picked details for. A match nobody has looked at isn't one.
   */
  const answers = (): LinkAnswer[] =>
    rows.flatMap((r, i): LinkAnswer[] => {
      if (!chosen.has(i) && !edited.has(i) && !replaceChoice.has(i)) return [];
      const d = linkDecision(i);
      // Picks left from a link since undone or moved away: nobody said "don't link".
      if (!chosen.has(i) && !d.onList) return [];
      const none = { ctUserId: r.ctUserId, ehEmployeeId: null, externalIdToReplace: null, useConnecteam: null };
      if (!d.onList) return [{ ...none, answer: "dont_link" }];
      if (d.ehEmployeeId === null) return [{ ...none, answer: "new_hire" }];
      const replace = replaceChoice.get(i);
      return [
        {
          ctUserId: r.ctUserId,
          answer: "link",
          ehEmployeeId: d.ehEmployeeId,
          externalIdToReplace: replace === undefined ? null : replace ? theirExternalId(d.ehEmployeeId) : "",
          useConnecteam: edited.has(i) ? sentFromConnecteam(i).map((x) => x.unit) : null,
        },
      ];
    });
  /** Puts back an unfinished run's answers (#311). One that's no longer possible is asked again. */
  const restore = (saved: readonly LinkAnswer[]) => {
    const rowOf = new Map(rows.map((r, i) => [r.ctUserId, i]));
    for (const a of saved) {
      const i = rowOf.get(a.ctUserId);
      if (i === undefined || rows[i]!.kind === "alreadySynced") continue;
      const { ctUserId } = a;
      if (a.answer === "dont_link" && mustSayNew(i)) continue;
      if (a.answer !== "link") {
        chosen.set(i, a.answer === "new_hire" ? { ctUserId, onList: true, ehEmployeeId: null } : { ctUserId, onList: false });
        continue;
      }
      const eh = a.ehEmployeeId;
      if (eh === null || !people.eh.has(eh) || ownedElsewhere(i, eh)) continue;
      chosen.set(i, { ctUserId, onList: true, ehEmployeeId: eh });
      // A replace was for the External ID seen then: another one is asked about again.
      if (a.externalIdToReplace === "") replaceChoice.set(i, false);
      else if (a.externalIdToReplace !== null && a.externalIdToReplace === theirExternalId(eh)) replaceChoice.set(i, true);
      if (a.useConnecteam) {
        picks.set(i, new Set(a.useConnecteam));
        edited.add(i);
      }
    }
    // A match moved to someone else's row then is still moved.
    for (const [i, d] of chosen) {
      if (!d.onList || d.ehEmployeeId === null) continue;
      const from = rows.findIndex((_, j) => j !== i && !chosen.has(j) && linkedEh(j) === d.ehEmployeeId);
      if (from < 0) continue;
      movedTo.set(from, { to: i, ehEmployeeId: d.ehEmployeeId, was: undefined, wasInReview: review.has(from) });
      review.add(from);
    }
  };

  /**
   * Puts row i back the way it was, giving back any link that was moved here -
   * unless it has since moved on, so no EH employee is ever linked twice.
   */
  const undo = (i: number) => {
    chosen.delete(i);
    for (const [from, m] of movedTo) {
      if (m.to !== i || linkedRow(m.ehEmployeeId) >= 0) continue;
      movedTo.delete(from);
      if (m.was) chosen.set(from, m.was);
      if (!m.wasInReview) review.delete(from);
    }
  };

  /** The selected row's number keys and Enter: link the choice they pick. */
  const choose = (i: number, str: string | undefined, key: LinkKey) => {
    const choices = choicesOf(rows[i]!);
    const n = key.name === "return" ? (choices.length === 1 ? 0 : -1) : str && /^[1-9]$/.test(str) ? Number(str) - 1 : -1;
    const c = choices[n];
    if (c !== undefined) link(i, c?.ehEmployeeId ?? null);
  };

  /** EH employees whose name or email holds the query, at least two characters of it. */
  const search = (i: number): string[] => {
    const q = query.trim().toLowerCase();
    if (q.length < 2) return [];
    const u = people.ct.get(rows[i]!.ctUserId);
    const own = u ? fullName(u.firstName, u.lastName).toLowerCase() : "";
    // Closest first: this person's name, then anyone not linked to another row.
    const rank = (e: LinkEhEmployee) => {
      const other = linkedRow(e.id);
      const taken = (other >= 0 && other !== i) || ownedElsewhere(i, e.id);
      return (fullName(e.firstName, e.surname).toLowerCase() === own ? 0 : 2) + (taken ? 1 : 0);
    };
    return [...people.eh.values()]
      .filter((e) => fullName(e.firstName, e.surname).toLowerCase().includes(q) || (e.email ?? "").toLowerCase().includes(q))
      .sort((a, b) => rank(a) - rank(b))
      .slice(0, SEARCH_HITS)
      .map((e) => e.id);
  };
  const searchKey = (i: number, str: string | undefined, key: LinkKey) => {
    if (key.name === "escape") searching = false;
    else if (key.name === "up") hit = Math.max(0, hit - 1);
    else if (key.name === "down") hit = Math.min(hits.length - 1, hit + 1);
    else if (key.name === "return") {
      const id = hits[hit];
      if (id !== undefined && link(i, id)) searching = false;
    } else {
      if (key.name === "backspace") query = query.slice(0, -1);
      else if (str && str.length === 1 && str >= " ") query += str;
      hits = search(i);
      hit = 0;
    }
  };

  /** The list's columns, sized for the terminal and the rows shown: its headings and one line per row. */
  const columns = (size: LinkScreenSize, shown: readonly number[]) => {
    const p = palette(size.color);
    const numW = String(rows.length).length;
    const nameW = Math.max(10, Math.min(22, Math.floor((size.columns - 90) / 2)));
    const ehName = (id: string) => {
      const e = people.eh.get(id);
      return e ? fullName(e.firstName, e.surname) : `EH ${id}`;
    };

    /** What a linked pair's Status adds (#225): a link that would block, the External ID, the details. */
    const linkNotes = (i: number, ehEmployeeId: string): string[] => {
      const notes: string[] = [];
      const r = rows[i]!;
      if (clashing.has(i)) notes.push(p.bad(`same EH employee as row ${clashesWith(i).map((j) => j + 1).join(", ")}`));
      if (r.wouldBlock === "payroll-id-elsewhere") notes.push(p.bad("link will be blocked: Payroll ID on another EH employee"));
      if (willReplace(i)) notes.push(p.change("EH External ID will be replaced"));
      else if (externalIdOf(i, ehEmployeeId) === "differs") notes.push(p.bad("EH External ID doesn't match · link will be blocked"));
      if (detailsUnchosen(i) || (edited.has(i) && detailsOf(i).length)) {
        const n = detailsOf(i).length;
        const k = sentFromConnecteam(i).length;
        notes.push(p.change(`${n} detail${n === 1 ? " differs" : "s differ"} · ${k ? `${k} from Connecteam` : "all EH's kept"}`));
      }
      return notes;
    };

    /** The mark, Employment Hero column and status for one row. */
    const cells = (i: number): [string, string, string] => {
      const r = rows[i]!;
      const d = decision(i);
      const mine = chosen.get(i);
      const linked = (id: string, status: string): [string, string, string] => [
        p.mark.ok,
        `${p.eh(cut(ehName(id), nameW))} ${p.dim(id)}`,
        status,
      ];
      if (mine && !mine.onList) return [p.mark.none, p.dim("(won't link)"), p.change("won't link")];
      if (mine?.onList) {
        if (mine.ehEmployeeId === null) return [p.mark.none, p.dim("(none)"), p.change(r.candidates.length ? "new hire, not this person" : "new hire")];
        return linked(mine.ehEmployeeId, [p.change("linked"), ...linkNotes(i, mine.ehEmployeeId)].join(p.dim(" · ")));
      }
      const moved = movedTo.get(i);
      if (moved !== undefined) {
        // Wherever it is now: it may have moved on since.
        const holder = linkedRow(moved.ehEmployeeId);
        return [p.mark.warn, p.dim("(none)"), p.change(`match moved to row ${(holder >= 0 ? holder : moved.to) + 1}`)];
      }
      if (r.kind === "taken") return [p.mark.bad, p.dim("(none)"), p.bad("Can't link: already linked to someone else")];
      if (r.kind === "alreadySynced") return linked(r.suggestion!, p.dim("already matched by Payroll ID"));
      if (r.kind === "newHire" && r.undecided) return [p.mark.warn, p.dim("(no match)"), p.change("left undecided: no match in EH")];
      if (r.unasked && !isLeftOut(i)) return [p.mark.warn, p.dim("(no match)"), p.change("not found in EH: new hire?")];
      if (r.kind === "newHire") return [p.mark.none, p.dim("(no match)"), p.dim("new hire")];
      const problem = r.candidates.flatMap((c) => c.reasons);
      // A pair linked by its match or an earlier run: its Status is what it still needs, if anything.
      if (d.onList && d.ehEmployeeId !== null && (r.kind === "matched" || r.kind === "onLinkList")) {
        const notes = linkNotes(i, d.ehEmployeeId);
        const terminated = problem.includes("terminated") ? [p.dim(REASON.terminated)] : [];
        const [mark, ehCol] = linked(d.ehEmployeeId, "");
        if (notes.length) return [p.mark.warn, ehCol, notes.join(p.dim(" · "))];
        return [mark, ehCol, [p.dim(r.kind === "matched" ? "matched by email" : "on the Link list"), ...terminated].join(p.dim(" · "))];
      }
      if (d.onList && !problem.length) {
        if (d.ehEmployeeId === null) return [p.mark.none, p.dim("(none)"), p.dim("new hire, not this person")];
        return linked(d.ehEmployeeId, p.dim(r.kind === "matched" ? "matched by email" : "on the Link list"));
      }
      const several = r.candidates.length > 1;
      const ehCol = several ? p.dim(`(${r.candidates.length} EH employees)`) : r.candidates[0] ? p.change(`${cut(ehName(r.candidates[0].ehEmployeeId), nameW)} ?`) : p.dim("(none)");
      if (savedButUnlinkable(r)) {
        const why = [...new Set(problem.filter((x) => UNLINKABLE.includes(x)))].map((x) => REASON[x]);
        return [p.mark.warn, ehCol, p.change(`saved link will be removed: ${why.join(", ")}`)];
      }
      if (r.kind === "held" && r.undecided) return [p.mark.warn, ehCol, p.change("held on approval: left undecided")];
      if (r.kind === "held") {
        const what = several ? `${r.candidates.length} EH employees` : r.candidates[0] ? `EH ${r.candidates[0].ehEmployeeId}` : "EH";
        return [p.mark.warn, ehCol, p.change(`held on approval: matches ${what}`)];
      }
      const why = several ? "pick one" : [...new Set(problem)].map((x) => REASON[x]).join(", ") || "matched by email";
      return [p.mark.warn, ehCol, p.change(r.undecided ? `left undecided: ${why}` : why)];
    };
    const packCell = (pk: PackStatus) =>
      pad(pk === "readyForReview" ? p.change(PACK_LABEL[pk]) : pk === "approvedNotSynced" ? p.bad(PACK_LABEL[pk]) : p.dim(PACK_LABEL[pk]), PACK_W);
    const statusW = Math.max(6, ...shown.map((i) => visibleWidth(cells(i)[2])));
    const fixedW = 2 + numW + 1 + p.markWidth + 1 + nameW + 1 + 3 + nameW + 7 + 1 + PACK_W + 1;
    const emailW = Math.max(EMAIL_W.min, Math.min(EMAIL_W.max, size.columns - fixedW - statusW));
    const heading = (label: string, w: number, colour: (s: string) => string = (x) => x) => p.bold(colour(pad(cut(label, w), w)));
    const headings = [
      `  ${"#".padStart(numW)} ${" ".repeat(p.markWidth)} ${heading("Connecteam user", nameW, p.ct)} ${heading("Connecteam email", emailW, p.ct)}   ${heading("Employment Hero match", nameW + 7, p.eh)} ${heading("Pack", PACK_W)} ${p.bold("Status")}`,
    ];
    const line = (i: number, selected: boolean) => {
      const u = people.ct.get(rows[i]!.ctUserId);
      const [m, ehCol, status] = cells(i);
      const name = p.ct(pad(cut(u ? fullName(u.firstName, u.lastName) : `Connecteam ${rows[i]!.ctUserId}`, nameW), nameW));
      const ptr = selected ? (size.color ? p.ct("▶") : ">") : " ";
      return `${ptr} ${String(i + 1).padStart(numW)} ${pad(m, p.markWidth)} ${selected ? p.bold(name) : name} ${pad(cut(u?.email ?? "", emailW), emailW)} → ${pad(ehCol, nameW + 7)} ${packCell(rows[i]!.pack)} ${status}`;
    };
    return { p, headings, line };
  };

  /** The Edit pop-up for one pair (#225, #222 variant A): who, then 1 EH External ID and 2 Details. */
  const editPopup = (e: NonNullable<typeof editing>, p: Palette, size: LinkScreenSize): string[] => {
    const r = rows[e.i]!;
    const ehId = linkedEh(e.i)!;
    const u = people.ct.get(r.ctUserId);
    const eh = people.eh.get(ehId);
    const label = (s: string) => p.dim(pad(s, 20));
    const ptr = (on: boolean) => (on ? (size.color ? p.ct("▶") : ">") : " ");
    const radio = (on: boolean) => (size.color ? (on ? p.ct("●") : p.dim("○")) : on ? "(x)" : "( )");

    const payrollId = u?.payrollId.trim() ?? String(r.ctUserId);
    const idName = payrollId === String(r.ctUserId) ? "Connecteam User ID" : "Connecteam Payroll ID";
    const theirs = eh?.externalId?.trim() || null;
    const idState = externalIdOf(e.i, ehId);
    const popupOptions = editOptions(e.i);
    /** One option row and its explanation, under the bar when selected. */
    const option = (k: number, picked: boolean, text: string, why: readonly string[] = [], indent = ""): Body[] => [
      { text: `${indent}${ptr(k === e.at)} ${radio(picked)} ${picked ? p.bold(text) : text}`, bar: k === e.at },
      ...why.map((w) => `${indent}        ${p.dim(w)}`),
    ];
    const idBody: Body[] = [
      `${label("EH External ID")}${theirs === null ? p.dim("(blank)") : p.eh(theirs)}${theirs !== null && theirs === ehId ? `   ${p.mark.warn} ${p.change("this is their EH Employee ID")}` : ""}`,
      `${label(idName)}${p.ct(payrollId)}`,
      "",
    ];
    if (idState === "blank") idBody.push(`${p.mark.ok} ${p.ok(`Blank in EH: it'll be set to their ${idName}.`)}`);
    else if (idState === "matches") idBody.push(`${p.mark.ok} ${p.ok("They match. Nothing to choose.")}`);
    else if (canReplace(e.i) && theirs !== null) {
      // #222 item 4: keep it (the link is blocked), or replace it, each saying what it does.
      const at = (replace: boolean) => popupOptions.findIndex((o) => o.kind === "replace" && o.replace === replace);
      const replacing = willReplace(e.i);
      idBody.push(
        p.dim("They don't match. Pick one:"),
        "",
        ...option(at(false), !replacing, `Keep EH's External ID (${theirs})`, ["Nothing changes in EH. The link is blocked, and an alert is posted."]),
        "",
        ...option(at(true), replacing, `Replace it with the ${idName} (${payrollId})`, [`Overwritten at the link, only if EH still holds ${theirs}.`]),
      );
      if (e.confirming) {
        idBody.push("", `${p.mark.warn} ${p.change(`Replace EH External ID ${theirs} with ${idName} ${payrollId}?`)}   ${p.bold("y")} ${p.dim("replace")}   ${p.bold("n")} ${p.dim("keep EH's")}`);
      }
    } else if (options.checks) {
      // #222 item 5: say why each check fails and how to fix it, names only.
      const { differs } = options.checks(r.ctUserId, ehId);
      const at = (choice: string) => popupOptions.findIndex((o) => o.kind === "cantReplace" && o.choice === choice);
      idBody.push(
        `${p.mark.bad} ${p.bad("They don't match, and it can't be replaced.")}`,
        p.dim("  Replacing needs proof it's the same person. None of the checks agree:"),
        "",
        ...(["email", "tfn", "nameDob"] as const).map(
          (k) => `    ${p.mark.bad} ${p.dim(pad(CHECK_NAME[k], 22))}${differs.includes(k) ? "different in Connecteam and EH" : "not in both to compare"}`,
        ),
        "",
        p.dim("  To fix: make one of these agree in Connecteam or EH (say, the email),"),
        p.dim(`  or set EH's External ID to their ${idName} yourself, then run the link stage again.`),
        "",
        p.dim("For now:"),
        "",
        ...option(at("held"), linkedEh(e.i) !== null, "Leave the link blocked", ["Nothing is written and an alert is posted, until it's fixed."]),
        "",
        ...option(at("unlink"), false, "Don't link this person", ["Comes off the Link list. Treated as a new hire from then on."]),
        "",
        ...option(at("repick"), false, "Pick a different EH employee", ["Back to the list's search for this row."]),
      );
    } else idBody.push(`${p.mark.bad} ${p.bad("They don't match: the link will be blocked.")}`);

    const details = detailsOf(e.i);
    const detailBody: Body[] = [];
    // A stored Baseline is kept unless a pick here takes it again (#224).
    const at = r.saved?.hasBaseline && r.saved.confirmedAt !== undefined ? confirmedOn(r.saved.confirmedAt) : null;
    if (at) {
      detailBody.push(
        `${p.mark.warn} ${p.change(`Confirmed ${at}: changes since then are sent at the link.`)}`,
        p.change(`  A pick here takes the Baseline again: changes since ${at} are decided here, not sent.`),
        "",
      );
    }
    if (!details.length) detailBody.push(`${p.mark.ok} ${p.ok("All the same in both. Nothing to choose.")}`);
    else {
      detailBody.push(p.dim("These differ between Connecteam and EH. Values aren't shown."));
      for (const d of details) {
        const named = d.fields.length === 1 && d.fields[0] === d.label ? d.label : `${d.label} (${d.fields.join(", ")})`;
        detailBody.push("", p.bold(named));
        const useCt = picks.get(e.i)?.has(d.unit) ?? false;
        for (const use of [false, true]) {
          const k = popupOptions.findIndex((o) => o.kind === "detail" && o.unit === d.unit && o.use === use);
          const on = k === e.at;
          const picked = use === useCt;
          const text = use ? "Use Connecteam's" : "Keep EH's";
          detailBody.push({ text: `  ${ptr(on)} ${radio(picked)} ${picked ? p.bold(text) : text}`, bar: on });
        }
      }
    }

    const sent = sentFromConnecteam(e.i);
    const n = details.length;
    const sectionW = Math.max(56, ...[...idBody, ...detailBody].map((l) => visibleWidth(typeof l === "string" ? l : l.text) + 4));
    return box(
      p,
      size,
      `Edit · ${u ? fullName(u.firstName, u.lastName) : `Connecteam ${r.ctUserId}`}`,
      [
        `${label("Connecteam user")}${p.ct(u ? fullName(u.firstName, u.lastName) : "")}  ${p.dim(u?.email ?? "(no email)")}`,
        `${label("Employment Hero")}${p.eh(eh ? fullName(eh.firstName, eh.surname) : "")}  ${p.dim(`EH Employee ID ${ehId}`)}`,
        "",
        ...box(p, size, "1  EH External ID", idBody, [], sectionW),
        "",
        ...box(p, size, `2  Details${n ? ` (${n === 1 ? "1 differs" : `${n} differ`})` : ""}`, detailBody, [], sectionW),
        "",
        p.dim(`Link notice will say: ${sent.length ? `Sent from Connecteam: ${sent.map((d) => d.label).join(", ")}` : "(just linked)"}`),
      ],
      [`${p.bold("↑↓")} ${p.dim("move")}     ${p.bold("Enter")} ${p.dim("pick")}     ${p.bold("Esc / Backspace")} ${p.dim("done, back to the list")}`],
    );
  };

  /**
   * The "Save these links?" pop-up (#222 item 8): what the save does, in
   * counts. Links that will be blocked are counted, and don't stop the save: that's a
   * choice the Edit pop-up shows. Everyone who will be created is named, with
   * their row number, so the admin can go back and link one (#264).
   */
  const savePopup = (p: Palette, size: LinkScreenSize): string[] => {
    const all = rows.map((_, i) => i);
    const ds = all.map(decision);
    const linked = all.filter((i) => linkedEh(i) !== null);
    const toLink = linked.length;
    const wont = all.filter((i) => chosen.get(i)?.onList === false).length;
    const newHires = all.filter(isNewHire).length;
    /** Still the pair an earlier run saved, with nothing picked this run. */
    const asSaved = (i: number) => rows[i]!.saved !== undefined && linkedEh(i) === rows[i]!.suggestion && !edited.has(i);
    const reconfirmed = linked.filter((i) => asSaved(i) && !rows[i]!.saved!.hasBaseline).length;
    const replaced = linked.filter(willReplace).length;
    const held = linked.filter(
      (i) => (externalIdOf(i, linkedEh(i)!) === "differs" && !willReplace(i)) || (asSaved(i) && rows[i]!.wouldBlock === "payroll-id-elsewhere"),
    ).length;
    // Choices are made now for every pair whose Baseline this save takes: all but a stored one kept.
    const choosing = linked.filter((i) => !(asSaved(i) && rows[i]!.saved!.hasBaseline));
    const sent = new Map<string, number>();
    for (const i of choosing) for (const d of sentFromConnecteam(i)) sent.set(d.label, (sent.get(d.label) ?? 0) + 1);
    const kept = choosing.reduce((n, i) => n + detailsOf(i).length - sentFromConnecteam(i).length, 0);
    // Not reviewed: a saved link that's still possible stays as it was; anyone else is undecided, so held (#264).
    const unreviewed = [...review].filter((i) => !isReviewed(i));
    const keptAsSaved = unreviewed.filter((i) => ds[i]!.onList).length;
    const left = all.filter(isUndecided).length;

    // Wrapped to the terminal, never cut: these names are what the admin checks.
    const textW = Math.max(20, size.columns - 6);
    const numW = String(rows.length).length;
    const nameOf = (i: number) => {
      const u = people.ct.get(rows[i]!.ctUserId);
      return (u && fullName(u.firstName, u.lastName)) || `Connecteam ${rows[i]!.ctUserId}`;
    };
    /** A heading and everyone under it, or nothing for nobody. */
    const named = (heading: string, who: readonly number[]) =>
      who.length
        ? [
            "",
            ...wrap(`${heading} (${who.length}):`, textW, " ", "").map(p.bold),
            ...who.flatMap((i) => wrap(`${String(i + 1).padStart(numW + 2)}  ${nameOf(i)}`, textW, " ", " ".repeat(numW + 4)).map(p.ct)),
          ]
        : [];
    const createdLines = [
      ...named("Will be created as new in Employment Hero when approved", all.filter(willBeCreated)),
      ...named("Marked don't link, so also created unless the check on approval finds them in EH", all.filter((i) => isDontLink(i) && !isLeftOut(i))),
    ];
    if (createdLines.length) {
      createdLines.push("", ...wrap("Already in EH? Go back, press Tab to find them, then / to link them.", textW, " ", "").map(p.dim));
    }

    const label = (s: string) => p.dim(pad(s, 30));
    const count = (n: number, colour: (s: string) => string) => (n ? colour(String(n)) : "0");
    const body = [
      `${label("To link")}${p.ok(String(toLink))}`,
      `${label("New hires")}${newHires}`,
      ...(wont ? [`${label("Won't link")}${p.change(String(wont))}`] : []),
      `${label("Re-confirmed")}${reconfirmed}${reconfirmed ? p.dim("  (saved before Baselines: one is taken now)") : ""}`,
      "",
      `${label("EH External ID replaced")}${count(replaced, p.change)}`,
      `${label("Link will be blocked")}${count(held, p.bad)}${held ? p.dim("  (EH External ID doesn't match, or their Payroll ID is on another EH employee)") : ""}`,
      "",
      `${label("Sent from Connecteam at link")}${sent.size ? p.change([...sent].map(([d, n]) => (n > 1 ? `${d} ×${n}` : d)).join(", ")) : "nothing"}`,
      `${label("Kept as EH's")}${kept} detail${kept === 1 ? "" : "s"}`,
      "",
      ...(keptAsSaved ? [`${label("Not reviewed, kept as saved")}${p.change(String(keptAsSaved))}`] : []),
      ...(left ? [`${label("Not reviewed, left unlinked")}${p.change(String(left))}  ${p.dim("(held on approval, not created)")}`] : []),
      ...(unreviewed.length || left ? [] : [p.ok("Everything reviewed")]),
      ...createdLines,
    ];
    const [save, back] = [`${p.bold("y")} ${p.dim("save")}`, `${p.bold("Esc / Backspace / n")} ${p.dim("back")}`];
    // The box adds its two edges, the rule and the keys.
    const scrolls = body.length + 4 > size.rows;
    return box(p, size, "Save these links?", body, [scrolls ? `${save}   ${p.bold("↑↓ PgUp PgDn")} ${p.dim("scroll")}   ${back}` : `${save}     ${back}`]);
  };

  /** What the admin must know whichever row they're on (#311), each wrapped and never cut. */
  const alerts = (p: Palette): string[] => [
    ...[...clashes()].map(([id, who]) => {
      const e = people.eh.get(id);
      const name = e ? `${fullName(e.firstName, e.surname)} (EH ${id})` : `EH ${id}`;
      return `${p.mark.bad} ${p.bad(`Rows ${who.map((i) => i + 1).join(" and ")} are matched to the same EH employee, ${name}. Fix it before you save: x on the wrong one.`)}`;
    }),
    ...(saveFailed ? [`${p.mark.warn} ${p.change("Your last answers aren't saved yet. Trying again at the next key.")}`] : []),
  ];

  restore(options.answers ?? []);
  findClashes();

  return {
    /** One keypress, as readline gives it: "save" or "cancel" ends the screen. */
    press(str: string | undefined, key: LinkKey): "save" | "cancel" | null {
      if (key.ctrl && key.name === "c") return "cancel";
      if (editing) {
        editKey(str, key);
        return null;
      }
      // Only pressing the same Enter (or number) again confirms a move; anything else drops it.
      if (key.name !== "return" && !(str && /^[1-9]$/.test(str))) pendingMove = null;
      if (confirming) {
        if (str === "y") return "save";
        if (str === "n" || key.name === "escape" || key.name === "backspace") confirming = false;
        else if (key.name === "up") saveScroll.top--;
        else if (key.name === "down") saveScroll.top++;
        else if (key.name === "pageup") saveScroll.top -= saveScroll.page;
        else if (key.name === "pagedown") saveScroll.top += saveScroll.page;
        return null;
      }
      const v = visible();
      const i = v[cursor];
      if (searching && i !== undefined) searchKey(i, str, key);
      else if (key.name === "up") cursor = Math.max(0, cursor - 1);
      else if (key.name === "down") cursor = Math.min(v.length - 1, cursor + 1);
      else if (key.name === "pageup") cursor = Math.max(0, cursor - PAGE);
      else if (key.name === "pagedown") cursor = Math.max(0, Math.min(v.length - 1, cursor + PAGE));
      else if (key.name === "tab" || str === "s") {
        if (str === "s") byPack = !byPack;
        else showAll = !showAll;
        cursor = Math.max(0, i === undefined ? 0 : visible().indexOf(i));
      } else if (str === "c" && clashing.size) cursor = Math.max(0, visible().indexOf(Math.min(...clashing)));
      else if (str === "c") [confirming, saveScroll] = [true, { top: 0, page: 1 }];
      else if (i === undefined) return null;
      else if (str === "x" && mustSayNew(i)) undo(i);
      else if (str === "x") {
        chosen.set(i, { ctUserId: rows[i]!.ctUserId, onList: false });
        if (!showAll) cursor = nextUnreviewed();
      } else if (str === "u") undo(i);
      else if (str === "/") [searching, query, hits, hit] = [true, "", [], 0];
      else if ((str === "e" || key.name === "return") && canEdit(i)) openEdit(i);
      else choose(i, str, key);
      findClashes();
      // An undo can take a row out of To review: keep the cursor on the list.
      cursor = Math.max(0, Math.min(cursor, visible().length - 1));
      return null;
    },
    /** Everyone, as a plain table: for printing off a terminal. */
    table(size: Omit<LinkScreenSize, "rows">): string[] {
      const all = rows.map((_, i) => i);
      const { p, headings, line } = columns({ ...size, rows: 0 }, all);
      return [...matchLine(p, size.columns), ...headings, ...all.map((i) => line(i, false))];
    },
    /** The whole frame, one string per terminal line. */
    render(size: LinkScreenSize): string[] {
      const { p, headings, line } = columns(size, visible());
      const v = visible();

      /** Their EH Employee ID hint names this EH employee too (#226): it confirms, never decides. */
      const hintAgrees = (r: LinkRow, ehEmployeeId: string): string[] =>
        r.hintAgrees && ehEmployeeId === r.suggestion ? [`    ${p.mark.ok} ${p.ok("EH Employee ID agrees")}`] : [];

      /** A linked pair's two status lines (#222 item 1): its EH External ID, and its details. */
      const pairLines = (i: number, ehEmployeeId: string): string[] => {
        const id = externalIdOf(i, ehEmployeeId);
        const idText =
          id === "blank"
            ? p.dim("blank in EH, will be set")
            : id === "matches"
              ? p.ok("matches")
              : willReplace(i)
                ? p.change("will be replaced at the link")
                : p.bad("doesn't match · link will be blocked");
        const n = detailsOf(i).length;
        const k = sentFromConnecteam(i).length;
        const r = rows[i]!;
        const stored = r.saved?.hasBaseline && linkedEh(i) === r.suggestion && !edited.has(i);
        const detailText = !n
          ? p.dim("all the same")
          : stored
            ? p.dim(`${n} differ${n === 1 ? "s" : ""} · chosen when confirmed`)
            : p.change(`${n} differ${n === 1 ? "s" : ""} · ${k ? `${k} from Connecteam` : "all EH's kept"}`);
        return [`    ${p.dim(pad("EH External ID", 16))}${idText}`, `    ${p.dim(pad("Details", 16))}${detailText}`];
      };

      /** The selected person and what they can be linked to. */
      const panel = (): string[] => {
        const i = v[cursor];
        if (i === undefined) return [p.ok("  Nothing to review.")];
        const r = rows[i]!;
        const u = people.ct.get(r.ctUserId);
        const uName = u ? fullName(u.firstName, u.lastName) : "";
        const out = [`  ${p.bold(`Row ${i + 1}`)}  ${p.ct(uName || `Connecteam ${r.ctUserId}`)}  ${u?.email ?? p.dim("(no email)")}`];
        // Shown as fields of their own, so not repeated as reasons.
        const asFields = new Set<ChoiceReason>(["terminated", "hasPayrollId", "linkedElsewhere", "payrollIdShared"]);
        const ehLine = (id: string, lead: string, reasons: readonly ChoiceReason[] = []) => {
          const e = people.eh.get(id);
          if (!e) return `${lead}${p.eh(`EH ${id}`)}  ${p.change("no longer in EH")}`;
          const name = fullName(e.firstName, e.surname);
          const parts = [
            name.toLowerCase() === uName.toLowerCase() ? p.eh(name) : p.change(name),
            (e.email ?? "").toLowerCase() === (u?.email ?? "").toLowerCase() ? (e.email ?? "") : p.change(e.email ?? "(no email)"),
            p.eh(`EH ${e.id}`),
            e.status && /terminated/i.test(e.status) ? p.change("Terminated") : p.dim(e.status ?? "Active"),
          ];
          if (e.externalId) parts.push(p.change(`Payroll ID ${e.externalId}`));
          const other = linkedRow(id);
          if (other >= 0 && other !== i) parts.push(p.dim(`linked to row ${other + 1}`));
          else if (ownedElsewhere(i, id) && !reasons.includes("linkedElsewhere")) parts.push(p.bad("linked to someone else"));
          const why = reasons.filter((x) => !asFields.has(x)).map((x) => REASON[x]);
          if (why.length) parts.push(`${p.mark.warn} ${why.join(", ")}`);
          return `${lead}${parts.join("  ")}`;
        };
        if (searching) {
          const found = hits.length ? `${hits.length === SEARCH_HITS ? `first ${SEARCH_HITS}` : hits.length} found` : query.trim().length >= 2 ? "nothing found" : "type part of a name or email";
          out.push(`  ${p.eh("Search Employment Hero:")} ${query}${size.color ? "▏" : "_"}  ${p.dim(found)}`);
          hits.forEach((id, k) => out.push(ehLine(id, k === hit ? `  ${size.color ? p.ct("▶") : ">"} ` : `  ${k + 1}) `)));
        } else {
          const d = decision(i);
          const mine = chosen.get(i);
          if (mine && !mine.onList) out.push(`    ${p.change("Won't link")} ${p.dim("- checked again when they're approved")}`);
          else if (d.onList && d.ehEmployeeId === null) out.push(`    ${p.change(r.candidates.length ? "New hire, not this person" : "New hire")} ${p.dim("- syncs as a new employee on approval")}`);
          else if (d.onList && d.ehEmployeeId !== null && canEdit(i)) out.push(
              `  ${p.dim("Linked to")}`,
              ehLine(d.ehEmployeeId, "    "),
              ...hintAgrees(r, d.ehEmployeeId),
              ...pairLines(i, d.ehEmployeeId),
            );
          else if (r.kind === "alreadySynced" && r.suggestion) out.push(`  ${p.dim("Matched by Payroll ID")}`, ehLine(r.suggestion, "    "), ...hintAgrees(r, r.suggestion));
          else {
            const choices = choicesOf(r);
            if (mustSayNew(i) && !isLeftOut(i)) {
              out.push(`    ${p.change("Nobody in Employment Hero matches.")} ${p.dim("Held on approval until you say.")}`);
              out.push(`    ${p.bold("Enter")} ${p.dim("they're a new hire")}   ${p.bold("/")} ${p.dim("they're already in EH: find them")}`);
            } else if (choices.length) {
              out.push(`  ${p.dim(choices.length > 1 ? "Suggestions" : "Suggested")}`);
              choices.forEach((c, k) => {
                const lead = choices.length > 1 ? `  ${k + 1}) ` : "    ";
                out.push(c === null ? `${lead}${p.change("New hire, not this person")}` : ehLine(c.ehEmployeeId, lead, c.reasons));
              });
            }
            const blocked = r.candidates.filter((c) => !linkable(c));
            if (blocked.length) {
              out.push(`  ${p.dim("Can't link")}`);
              for (const c of blocked) {
                out.push(ehLine(c.ehEmployeeId, "    "));
                if (c.reasons.includes("linkedElsewhere")) out.push(`      ${p.dim("already linked to someone else: fix it in Connecteam or EH first")}`);
              }
            }
            if (!choices.length && !blocked.length) out.push(`    ${p.dim("No Employment Hero match: syncs as a new hire. Search if they're already in EH.")}`);
          }
        }
        if (pendingMove) out.push(`  ${p.change(`EH ${pendingMove} is linked to row ${linkedRow(pendingMove) + 1}. Enter again to move it here, Esc to cancel.`)}`);
        return out;
      };
      const legend = (): string => {
        const k = (key: string, what: string) => `${p.bold(key)} ${p.dim(what)}`;
        if (confirming) return `  ${k("y", "save and continue")}   ${k("n", "back to the list")}`;
        if (searching) return `  ${k("↑↓", "choose")}   ${k("Enter", "link")}   ${k("Esc", "back")}`;
        const i = v[cursor];
        const parts = [k("↑↓", "move")];
        if (v.length > PAGE) parts.push(k("PgUp/PgDn", "page"));
        if (i !== undefined) {
          const mine = chosen.get(i);
          const n = choicesOf(rows[i]!).length;
          // Settled: chosen this run, or a match or saved link that needs no review.
          const settled = mine !== undefined || (decision(i).onList && !needsReview(i));
          // Enter does the row's next step: edit a linked pair, link an unlinked one (#225).
          if (canEdit(i)) parts.push(k("Enter / e", "edit"));
          else if (!settled && n === 1) parts.push(k("Enter", rows[i]!.candidates.some(linkable) ? "link" : "new hire"));
          if (!settled && n > 1) parts.push(k(`1–${n}`, "link"));
          parts.push(k("/", "search EH"));
          if (mine?.onList !== false && !mustSayNew(i)) parts.push(k("x", "don't link"));
          if (mine) parts.push(k("u", "undo"));
        }
        parts.push(k("s", byPack ? "number order" : "sort by pack"), k("Tab", showAll ? "show to review" : "show everyone"), k("c", "confirm"));
        return `  ${parts.join("   ")}`;
      };

      const ds = rows.map((_, i) => decision(i));
      const toLink = ds.filter((d) => d.onList && d.ehEmployeeId !== null).length;
      const wont = rows.filter((_, i) => chosen.get(i)?.onList === false).length;
      const newHires = rows.filter((_, i) => isNewHire(i)).length;
      const W = size.columns;
      const done = reviewed();
      const barW = 20;
      const fill = review.size ? Math.round((done / review.size) * barW) : barW;
      const bar = size.color ? p.ok("█".repeat(fill)) + p.dim("░".repeat(barW - fill)) : `[${"#".repeat(fill)}${".".repeat(barW - fill)}]`;
      const tabs = showAll
        ? `${p.dim(`To review (${review.size})`)}  ${p.bold(p.ct(`[Everyone (${rows.length})]`))}`
        : `${p.bold(p.ct(`[To review (${review.size})]`))}  ${p.dim(`Everyone (${rows.length})`)}`;
      const head = [
        `${p.bold("Link Pre-existing employees")}   ${tabs}`,
        ...matchLine(p, W),
        ...alerts(p).flatMap((l) => wrap(l, W - 1, " ", "  ")),
        `${p.bold(`Reviewed ${done} of ${review.size}`)} ${bar}   ${p.ok(`${toLink} to link`)} · ${p.change(`${wont} won't link`)} · ${newHires} new hire${newHires === 1 ? "" : "s"}`,
        p.dim("─".repeat(Math.max(1, W - 1))),
        ...headings,
      ].map((l) => fit(l, W));
      const legendLines = wrap(legend(), W, "   ", "  ");
      const panelLines = panel().flatMap((l) => wrap(l, W, "  "));
      // The panel gets up to 9 lines; the list keeps at least 1, and 3 when there's room.
      const room = size.rows - head.length - 1 - legendLines.length;
      const panelH = Math.max(0, Math.min(9, panelLines.length, room - Math.min(3, Math.max(1, room - panelLines.length))));
      const listH = Math.max(1, room - panelH);
      if (cursor < top) top = cursor;
      if (cursor >= top + listH) top = cursor - listH + 1;
      top = Math.max(0, Math.min(top, Math.max(0, v.length - listH)));
      const body = v.slice(top, top + listH).map((i, k) => (top + k === cursor && size.color ? highlight(fit(line(i, true), W - 1), W - 1, size) : fit(line(i, top + k === cursor), W)));
      while (body.length < listH) body.push("");
      const more = v.length > listH ? `  ${top + 1}–${Math.min(v.length, top + listH)} of ${v.length}` : "";
      const rule = fit(p.dim("─".repeat(Math.max(1, W - 1 - more.length)) + more), W);
      const screenLines = [...head, ...body, rule, ...panelLines.slice(0, panelH), ...legendLines].slice(0, size.rows);
      if (editing) return overlay(screenLines, editPopup(editing, p, size), size);
      return confirming ? overlay(screenLines, savePopup(p, size), size, 3, saveScroll) : screenLines;
    },
    /** What the admin has answered so far (#311), for `link_answer`. */
    answers,
    /** Says on screen whether the last answers could be saved (#311). */
    answersSaved(ok: boolean): void {
      saveFailed = !ok;
    },
    decisions: (): LinkDecision[] => rows.map((_, i) => decision(i)),
    /** The Connecteam user ids of everyone flagged and left undecided (#264). */
    undecided: (): number[] => rows.flatMap((r, i) => (isUndecided(i) ? [r.ctUserId] : [])),
    /** The ids of everyone with a possible match marked "don't link", on this run or an earlier one (#264). */
    dontLink: (): number[] => rows.flatMap((r, i) => (isDontLink(i) ? [r.ctUserId] : [])),
  };
}

export type LinkScreen = ReturnType<typeof createLinkScreen>;
