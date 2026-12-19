import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readGitMetadata } from "../discovery/git.ts";
import { fail } from "../store/errors.ts";

const run = promisify(execFile);

/**
 * Reads one commit of the project's own repository. `sha` must already be
 * validated as hex. No hooks, filters, external diffs or network.
 */
export async function readCommit(
  folder: string,
  repoIdentity: string,
  sha: string,
  signal?: AbortSignal,
): Promise<string> {
  if (readGitMetadata(folder)?.repoIdentity !== repoIdentity)
    fail("stale_state", "The project folder no longer matches its repository");
  try {
    const { stdout } = await run(
      "git",
      [
        "--no-optional-locks",
        "--no-replace-objects",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "log.showSignature=false",
        "-c",
        "protocol.allow=never",
        "show",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--ignore-submodules=all",
        "--format=commit %H%n%cI%n%B",
        "--stat",
        "--patch",
        "--end-of-options",
        `${sha}^{commit}`,
      ],
      {
        cwd: folder,
        signal,
        timeout: 5000,
        maxBuffer: 256 * 1024,
        env: {
          PATH: process.env.PATH,
          LANG: "C",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_NO_LAZY_FETCH: "1",
          GIT_TERMINAL_PROMPT: "0",
          GIT_ALLOW_PROTOCOL: "",
        },
      },
    );
    return stdout;
  } catch {
    if (signal?.aborted) fail("provider_unavailable", "Generation cancelled");
    fail("not_found", "Cannot read that commit, or it is too large");
  }
}
