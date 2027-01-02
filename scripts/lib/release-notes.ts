/** The notes a release is made from: `release-notes/<number>.md`, laid out like `release-notes/TEMPLATE.md`. */

export interface ReleaseNotes {
  number: number;
  urgent: boolean;
  notice: string;
  notes: string;
}

/** The number of the release being prepared: the highest one with notes. Null when none has any. */
export function latestNumber(fileNames: string[]): number | null {
  const numbers = fileNames.flatMap((name) => /^([1-9]\d*)\.md$/.exec(name)?.[1] ?? []).map(Number);
  return numbers.length > 0 ? Math.max(...numbers) : null;
}

/** Throws, saying what to fix, when a line the client relies on is missing. */
export function parseReleaseNotes(number: number, text: string): ReleaseNotes {
  const file = `release-notes/${number}.md`;
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  const line = (label: string): string => {
    const found = lines.filter((l) => l.startsWith(`${label}:`));
    const value = found[0]?.slice(label.length + 1).trim();
    if (found.length !== 1 || !value || /^<.*>$/.test(value)) throw new Error(`${file} needs one "${label}:" line, filled in.`);
    return value;
  };

  if (lines[0]?.trim() !== `# Release ${number}`) throw new Error(`${file} must start with "# Release ${number}".`);
  const urgent = line("Urgent").toLowerCase();
  if (urgent !== "yes" && urgent !== "no") throw new Error(`${file}: "Urgent:" must be yes or no.`);
  const notice = line("What you'll notice");
  const notes = lines.slice(1).filter((l) => !/^(Urgent|What you'll notice):/.test(l)).join("\n").trim();
  if (/^<.*>$/m.test(notes)) throw new Error(`${file} still has a line from the template to fill in.`);
  return { number, urgent: urgent === "yes", notice, notes };
}
