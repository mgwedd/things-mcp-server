/**
 * deploy/macos/update-agent.sh: picking up a new build in the running
 * things-mcp agent after a git pull. Stand-ins for npm, launchctl, uname and
 * id stand in for macOS; nothing here runs launchd or a real build.
 */

import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve("deploy/macos/update-agent.sh");
const LABEL = "com.thingsmcp.relay";

// "loaded" exists while launchd knows the agent; "calls" logs every command.
const LAUNCHCTL = `#!/usr/bin/env bash
dir="$(dirname "$0")"
printf 'launchctl %s\\n' "$*" >>"$dir/calls"
case "$1" in
  print) [[ -f "$dir/loaded" ]] || exit 113; echo "state = running"; exit 0 ;;
  kickstart) [[ -f "$dir/loaded" ]] || exit 113; exit 0 ;;
  bootout) rm -f "$dir/loaded"; exit 0 ;;
  bootstrap) touch "$dir/loaded"; exit 0 ;;
esac
exit 64
`;

const NPM = `#!/usr/bin/env bash
dir="$(dirname "$0")"
printf 'npm %s\\n' "$*" >>"$dir/calls"
[[ -f "$dir/fail-build" && "$*" == "run build" ]] && exit 2
exit 0
`;

interface Run {
  status: number | null;
  stderr: string;
  calls: string[];
}

function setup(opts: { loaded?: boolean; installed?: boolean; failBuild?: boolean }): string {
  const dir = mkdtempSync(join(tmpdir(), "update-agent-test-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const tools: Record<string, string> = {
    launchctl: LAUNCHCTL,
    npm: NPM,
    uname: "#!/usr/bin/env bash\necho Darwin\n",
    id: "#!/usr/bin/env bash\necho 501\n",
  };
  for (const [name, body] of Object.entries(tools)) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
  if (opts.loaded) writeFileSync(join(bin, "loaded"), "");
  if (opts.failBuild) writeFileSync(join(bin, "fail-build"), "");
  if (opts.installed !== false) {
    mkdirSync(join(dir, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(join(dir, "Library", "LaunchAgents", `${LABEL}.plist`), "<plist/>\n");
  }
  return dir;
}

function run(dir: string): Run {
  const bin = join(dir, "bin");
  const res = spawnSync("bash", [SCRIPT], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      HOME: dir,
      LAUNCHCTL: join(bin, "launchctl"),
      NPM: join(bin, "npm"),
      LAUNCHD_WAIT_SECS: "0.01",
    },
  });
  const callsFile = join(bin, "calls");
  const calls = existsSync(callsFile) ? readFileSync(callsFile, "utf8").trim().split("\n") : [];
  return { status: res.status, stderr: res.stderr, calls };
}

describe("deploy/macos/update-agent.sh", () => {
  const dirs: string[] = [];
  after(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  const make = (opts: Parameters<typeof setup>[0]): string => {
    const d = setup(opts);
    dirs.push(d);
    return d;
  };

  it("builds, then restarts the loaded agent in place", () => {
    const r = run(make({ loaded: true }));
    assert.equal(r.status, 0, r.stderr);
    const ci = r.calls.indexOf("npm ci");
    const build = r.calls.indexOf("npm run build");
    const kick = r.calls.indexOf(`launchctl kickstart -k gui/501/${LABEL}`);
    assert.ok(ci >= 0 && build > ci && kick > build, r.calls.join("\n"));
    assert.ok(!r.calls.some((c) => c.startsWith("launchctl bootstrap")), "a loaded agent is restarted, not loaded again");
  });

  it("loads the agent when it was not running", () => {
    const r = run(make({}));
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.calls.some((c) => c.startsWith("launchctl bootstrap gui/501 ")), r.calls.join("\n"));
  });

  it("leaves the running agent alone when the build fails", () => {
    const r = run(make({ loaded: true, failBuild: true }));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /build failed/);
    assert.ok(!r.calls.some((c) => c.startsWith("launchctl kickstart") || c.startsWith("launchctl bootout")), r.calls.join("\n"));
  });

  it("refuses when the agent was never installed", () => {
    const r = run(make({ installed: false }));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /not installed/);
    assert.ok(!r.calls.some((c) => c.startsWith("npm")), r.calls.join("\n"));
  });
});
