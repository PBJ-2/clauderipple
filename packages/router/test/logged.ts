import fs from "node:fs";
import { flushAppendWriters } from "../src/append-writer.ts";

/**
 * A file the router's log writers append to, read once everything queued so far has been written: the
 * writers are asynchronous, so a read straight after a request would race them.
 */
export async function readLogged(file: string): Promise<string> {
  await flushAppendWriters();
  return fs.readFileSync(file, "utf8");
}
