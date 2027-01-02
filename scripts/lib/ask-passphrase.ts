/** Asks for a passphrase without showing it. Only ever from a person at a keyboard: no flag or variable can give it. */
import { createInterface } from "node:readline";
import { Writable } from "node:stream";

export function askPassphrase(question: string): Promise<string> {
  if (!process.stdin.isTTY) throw new Error("This needs a person at a terminal to type the passphrase.");
  process.stdout.write(question);
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const input = createInterface({ input: process.stdin, output: silent, terminal: true });
  return new Promise((resolve, reject) => {
    input.on("SIGINT", () => input.close());
    input.on("close", () => {
      process.stdout.write("\n");
      reject(new Error("Stopped."));
    });
    input.question("", (answer) => {
      resolve(answer);
      input.close();
    });
  });
}
