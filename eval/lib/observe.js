import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export const DUMP_ARMS = new Set(["flat", "b", "c", "d"]);

/**
 * Fetch an observation string for eval arms that use CLI dump.
 *
 * @param {object} opts
 * @param {string} opts.binary
 * @param {string} opts.url
 * @param {"flat"|"b"|"c"|"d"} opts.arm
 */
export async function observeDump({ binary, url, arm }) {
  const args = ["dump", url];
  if (arm === "flat") args.push("--format", "axtree");
  else if (arm === "b") args.push("--format", "axtree-nested");
  else if (arm === "c") args.push("--format", "axtree-nested", "--no-prune");
  else if (arm === "d") args.push("--format", "axtree", "--no-prune");
  else throw new Error(`unknown dump observation arm '${arm}'`);

  const { stdout } = await run(binary, args, {
    maxBuffer: 32 * 1024 * 1024,
    timeout: 120_000,
  });

  return stdout;
}
