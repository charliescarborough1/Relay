import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { spawn } from "node-pty";

const fixture = fileURLToPath(new URL("./fixture.mjs", import.meta.url));
const initial = { cols: 80, rows: 24 };
const resized = { cols: 104, rows: 34 };
const reattached = { cols: 92, rows: 28 };
const sample = "café 雪 ✓";
const maxOutput = 64 * 1024;

async function prove() {
  // A short path fits the macOS Unix-domain socket path limit.
  const root = mkdtempSync("/tmp/relay-pty-");
  const socket = join(root, "tmux.sock");
  const env = {
    HOME: root,
    XDG_CONFIG_HOME: root,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LANG: "en_US.UTF-8",
    TERM: "xterm-256color",
    TMPDIR: root,
  };
  const tmux = (args: string[]) =>
    execFileSync("tmux", ["-u", "-f", "/dev/null", "-S", socket, ...args], {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: 3000,
    }).trim();

  const abort = new AbortController();
  const interrupt = () => abort.abort(new Error("Proof interrupted"));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);

  function attach(target: string, size: typeof initial) {
    const pty = spawn(
      "tmux",
      ["-u", "-f", "/dev/null", "-S", socket, "attach-session", "-t", target],
      {
        ...size,
        cwd: root,
        env,
        name: "xterm-256color",
      },
    );
    let output = "";
    let exit: { exitCode: number; signal?: number } | undefined;
    pty.onData((chunk) => {
      output = (output + chunk).slice(-maxOutput);
    });
    pty.onExit((event) => {
      exit = event;
    });
    return {
      pty,
      output: () => output,
      exit: () => exit,
    };
  }

  async function waitFor<T>(description: string, check: () => T | undefined) {
    const deadline = Date.now() + 5000;
    do {
      abort.signal.throwIfAborted();
      const result = check();
      if (result !== undefined) return result;
      await delay(25, undefined, { signal: abort.signal });
    } while (Date.now() < deadline);
    throw new Error(`Timed out waiting for ${description}`);
  }

  async function see(client: ReturnType<typeof attach>, marker: string) {
    return waitFor(`terminal output ${marker}`, () => {
      if (client.output().includes(marker)) return true;
      assert.equal(
        client.exit(),
        undefined,
        "tmux client exited before emitting expected output",
      );
    });
  }

  const clients: ReturnType<typeof attach>[] = [];
  let serverStarted = false;
  try {
    assert.equal(lstatSync(root).mode & 0o777, 0o700);
    const target = tmux([
      "new-session",
      "-dP",
      "-F",
      "#{session_id}",
      "-s",
      "relay-proof",
      "-x",
      String(initial.cols),
      "-y",
      String(initial.rows),
      process.execPath,
      fixture,
    ]);
    serverStarted = true;
    assert.match(target, /^\$\d+$/);
    assert(lstatSync(socket).isSocket());
    tmux(["set-option", "-t", target, "status", "off"]);

    const pane = () =>
      tmux(["list-panes", "-t", target, "-F", "#{pane_id} #{pane_pid}"]);
    const identity = pane();
    const [, pid] = identity.split(" ");
    assert.match(identity, /^%\d+ \d+$/);
    const first = attach(target, initial);
    clients.push(first);
    await see(first, `fixture ready pid=${pid}`);

    first.pty.write(`echo ${sample}\r`);
    const marker = `fixture echo 1 ${sample}`;
    await see(first, marker);

    first.pty.resize(resized.cols, resized.rows);
    await see(first, `fixture size ${resized.cols}x${resized.rows}`);
    const paneSize = () =>
      tmux(["list-panes", "-t", target, "-F", "#{pane_width}x#{pane_height}"]);
    assert.equal(paneSize(), `${resized.cols}x${resized.rows}`);

    // Prefix Ctrl+B, then d. The client exits and the detached fixture stays alive.
    first.pty.write("\x02d");
    const exit = await waitFor("first client exit after detach", first.exit);
    assert.equal(exit.exitCode, 0);
    assert.equal(tmux(["list-sessions", "-F", "#{session_attached}"]), "0");
    assert.equal(pane(), identity);

    const second = attach(target, reattached);
    clients.push(second);
    await see(second, marker);
    await see(second, `fixture size ${reattached.cols}x${reattached.rows}`);
    assert.equal(paneSize(), `${reattached.cols}x${reattached.rows}`);
    assert.equal(pane(), identity);

    second.pty.write("\x03");
    await see(second, `fixture interrupt pid=${pid}`);
    second.pty.write("status\r");
    await see(second, `fixture status pid=${pid} echoes=1`);

    return [
      `Detached with zero clients and reattached to pane/process ${identity}`,
      `Fresh client saw the original output: ${marker}`,
      `Fixture and pane sizes: ${resized.cols}x${resized.rows}, then ${reattached.cols}x${reattached.rows}`,
      `Ctrl+C reached fixture PID ${pid}, which still reported echoes=1`,
    ];
  } finally {
    try {
      // Target only the server at the socket inside this invocation's directory.
      if (serverStarted) tmux(["kill-server"]);
    } finally {
      for (const client of clients) {
        if (!client.exit()) client.pty.kill();
      }
      rmSync(root, { recursive: true, force: true });
      process.removeListener("SIGINT", interrupt);
      process.removeListener("SIGTERM", interrupt);
    }
  }
}

const evidence = await prove();
console.log(evidence.join("\n"));
console.log("Removed the private Unix socket and temporary workspace");
