/**
 * The link stage's terminal (#154): runs the screen full-screen, on the
 * alternate screen with single keys, until the admin saves or cancels. However
 * it ends - saved, cancelled, or an error - the terminal is given back as it
 * was, so the error and the wizard's next lines show (and reach its log).
 */
import { emitKeypressEvents } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { LinkKey, LinkScreen } from "./link-screen.js";

export interface LinkTerminal {
  stdin: Readable & { setRawMode(on: boolean): unknown };
  stdout: Writable & { columns?: number; rows?: number };
  color: boolean;
  /** The terminal's background, when it says: the highlight bar is black only on a light one. */
  background?: "light" | "dark";
}

/**
 * The background a terminal reports in `COLORFGBG` ("fg;bg", its last part
 * an ANSI colour number: 0-6 and 8 dark, 7 and 9-15 light), or undefined
 * when it doesn't say. Most terminals don't: the bar is grey then, to read on either.
 */
export function terminalBackground(colorfgbg: string | undefined): "light" | "dark" | undefined {
  const bg = Number(colorfgbg?.split(";").at(-1));
  if (!colorfgbg || !Number.isInteger(bg) || bg < 0 || bg > 15) return undefined;
  return bg <= 6 || bg === 8 ? "dark" : "light";
}

/** `answered` runs after each key and saves any new answer (#311); the frame is drawn again once it has. It never rejects. */
export function driveLinkScreen(
  screen: LinkScreen,
  { stdin, stdout, color, background }: LinkTerminal,
  answered: () => Promise<void> = async () => {},
): Promise<"save" | "cancel"> {
  const size = () => ({ columns: stdout.columns || 100, rows: stdout.rows || 30, color, ...(background ? { background } : {}) });
  const draw = () => stdout.write("\u001b[H\u001b[2J" + screen.render(size()).join("\n"));
  stdout.write("\u001b[?1049h\u001b[?25l"); // alternate screen, hide cursor
  emitKeypressEvents(stdin);
  stdin.setRawMode(true);
  stdin.resume();
  return new Promise((resolve, reject) => {
    let open = true;
    const restore = () => {
      open = false;
      stdin.off("keypress", onKey);
      stdout.off("resize", onResize);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write("\u001b[?25h\u001b[?1049l");
    };
    const guarded = (fn: () => void) => {
      try {
        fn();
      } catch (err) {
        restore();
        reject(err);
      }
    };
    function onResize() {
      guarded(draw);
    }
    function onKey(str: string | undefined, key: LinkKey = {}) {
      guarded(() => {
        const done = screen.press(str, key);
        if (!done) {
          draw();
          void answered().then(() => {
            if (open) guarded(draw);
          });
          return;
        }
        restore();
        resolve(done);
      });
    }
    stdin.on("keypress", onKey);
    stdout.on("resize", onResize);
    guarded(draw);
  });
}
