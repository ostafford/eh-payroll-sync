/**
 * Who might be the same person under another name (#311): a nickname, a typo,
 * a changed surname. Pure, and only ever a suggestion for the admin to answer.
 * The mobile is compared here in memory and goes no further (ADR-0001).
 */
export interface NamedPerson {
  firstName: string;
  surname: string;
  /** EH's own "Preferred name", when it holds one. */
  preferredName?: string | null;
  mobile?: string | null;
}

export type CloseReason = "closeName" | "sameMobile";

/** Names used for one another. A name can be in several: Alex is Alexander or Alexandra. */
const NICKNAMES: readonly ReadonlySet<string>[] = [
  "abigail abby abbie gail",
  "alexander alex alec sandy xander lex",
  "alexandra alex sandra sandy lexi",
  "andrew andy drew",
  "anthony tony ant",
  "antonio tony toni",
  "antonia toni",
  "barbara barb babs",
  "benjamin ben benji",
  "catherine katherine kathryn katharine cathy kathy kate katie cate kat kit",
  "charles charlie chuck chas",
  "charlotte charlie lottie",
  "christine christina chris chrissy tina",
  "christopher chris kit topher",
  "daniel dan danny",
  "danielle dani",
  "david dave davey",
  "deborah debra deb debbie",
  "dorothy dot dottie",
  "edward ed eddie ted ned",
  "eleanor ellie nell nora",
  "elizabeth liz lizzie beth betty eliza libby elsie",
  "emily em emmy",
  "francis frank fran",
  "frances fran frankie",
  "frederick fred freddie",
  "gabriel gabe",
  "gerald gerry jerry",
  "gregory greg",
  "harold harry hal",
  "henry harry hank",
  "isabella isabelle isobel bella izzy",
  "jacob jake",
  "jacqueline jackie",
  "james jim jimmy jamie",
  "jennifer jen jenny",
  "jessica jess jessie",
  "john jon jack johnny jonathan",
  "joseph joe joey",
  "josephine jo josie",
  "joshua josh",
  "judith judy",
  "kenneth ken kenny",
  "kimberley kimberly kim",
  "lawrence laurence larry laurie",
  "leonard len lenny leo",
  "lillian lily lil",
  "louis lewis lou louie",
  "louise lou",
  "madeleine madeline maddie maddy",
  "margaret maggie meg peggy marg marge greta",
  "matthew matt",
  "maxwell maximilian max",
  "michael mike mick mickey",
  "michelle shelly",
  "mohammed mohammad muhammad mohamed mo",
  "nathan nathaniel nate",
  "nicholas nicolas nick nicky",
  "nicole nicola nicky nikki",
  "olivia liv livvy",
  "oliver ollie",
  "pamela pam",
  "patricia pat patty tricia trish",
  "patrick pat paddy",
  "peter pete",
  "philip phillip phil",
  "raymond ray",
  "rebecca becky bec becca",
  "richard rick ricky rich dick",
  "robert rob robbie bob bobby bert",
  "ronald ron ronnie",
  "samantha sam sammy",
  "samuel sam sammy",
  "sarah sara sally sadie",
  "stephen steven steve stevie",
  "stephanie steph",
  "susan suzanne sue susie",
  "theodore theo ted teddy",
  "theresa teresa terry tess",
  "terence terrence terry",
  "thomas tom tommy",
  "timothy tim timmy",
  "valerie val",
  "victoria vicky vic tori",
  "victor vic",
  "vincent vince vinnie",
  "william will bill billy willy liam",
  "zachary zach zac zack",
].map((names) => new Set(names.split(" ")));

/** Parts of a surname that say nothing about who it belongs to. */
const PARTICLES: ReadonlySet<string> = new Set(["van", "von", "der", "den", "del", "della", "bin", "ibn", "abu", "dos", "das", "san", "saint", "the"]);

/** A name's words, without case, accents or apostrophes. */
const words = (name: string): string[] =>
  name
    .normalize("NFD")
    .replace(/[\p{M}'’`]/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/** Whether two names are one added, dropped or changed letter apart. Not for short names, where that's usually someone else. */
function oneLetterOut(a: string, b: string): boolean {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length < 5 || long.length - short.length > 1) return false;
  let i = 0;
  while (i < short.length && short[i] === long[i]) i++;
  return short.slice(short.length === long.length ? i + 1 : i) === long.slice(i + 1);
}

/** What's compared of one person, worked out once. */
interface Keys {
  /** The first word of the first name, and of the preferred name. */
  first: string[];
  wholeFirst: string;
  surname: string;
  surnameParts: string[];
  mobile: string | null;
}

function keysOf(p: NamedPerson): Keys {
  const first = words(p.firstName);
  const surname = words(p.surname);
  const preferred = words(p.preferredName ?? "");
  const digits = (p.mobile ?? "").replace(/\D/g, "");
  return {
    first: [first[0], preferred[0]].filter((w) => w !== undefined),
    wholeFirst: first.join(""),
    surname: surname.join(""),
    surnameParts: surname.filter((w) => w.length >= 3 && !PARTICLES.has(w)),
    // An Australian number's own 9 digits, whether written 04…, 614… or +61 4….
    mobile: digits.length >= 9 ? digits.slice(-9) : null,
  };
}

const sameFirst = (a: Keys, b: Keys) => a.first.some((x) => b.first.includes(x));

function closeFirst(a: Keys, b: Keys): boolean {
  return a.first.some((x) =>
    b.first.some(
      (y) =>
        x === y ||
        NICKNAMES.some((names) => names.has(x) && names.has(y)) ||
        (Math.min(x.length, y.length) >= 3 && (x.startsWith(y) || y.startsWith(x))) ||
        oneLetterOut(x, y),
    ),
  );
}

function compare(a: Keys, b: Keys): CloseReason | null {
  if (a.mobile !== null && a.mobile === b.mobile && closeFirst(a, b)) return "sameMobile";
  if (!a.surname || !b.surname) return null;
  const sharesSurname = a.surname === b.surname || a.surnameParts.some((w) => b.surnameParts.includes(w));
  if (sharesSurname && closeFirst(a, b)) return "closeName";
  if (oneLetterOut(a.surname, b.surname) && sameFirst(a, b)) return "closeName";
  return a.wholeFirst === b.surname && a.surname === b.wholeFirst ? "closeName" : null;
}

/** Why these two might be one person, or null. */
export const closeMatch = (a: NamedPerson, b: NamedPerson): CloseReason | null => compare(keysOf(a), keysOf(b));

/** Finds everyone in `people` with a close name, a shared mobile first. */
export function closeNameFinder<T extends NamedPerson>(people: readonly T[]): (who: NamedPerson) => { person: T; reason: CloseReason }[] {
  const keyed = people.map((person) => ({ person, keys: keysOf(person) }));
  return (who) => {
    const keys = keysOf(who);
    const found = keyed.flatMap(({ person, keys: theirs }) => {
      const reason = compare(keys, theirs);
      return reason === null ? [] : [{ person, reason }];
    });
    return found.sort((a, b) => Number(b.reason === "sameMobile") - Number(a.reason === "sameMobile"));
  };
}
