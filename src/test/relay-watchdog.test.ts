/**
 * deploy/macos/relay-watchdog.sh and the LaunchAgent that runs it: the relay's
 * Colima VM is started again when it stops, only the things-relay profile
 * is ever started, and the reason it stopped is kept in the log.
 *
 * A stand-in colima records its calls; nothing here runs Colima or launchd.
 */

import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const WATCHDOG = resolve("deploy/macos/relay-watchdog.sh");
const PLIST = resolve("deploy/macos/com.thingsmcp.colima.plist");

// "running" in the stub's folder makes status succeed; "fail" makes start fail.
const STUB = `#!/usr/bin/env bash
dir="$(dirname "$0")"
printf '%s\\n' "$*" >>"$dir/calls"
case "$1" in
  status) [[ -f "$dir/running" ]] && exit 0; exit 1 ;;
  start) [[ -f "$dir/fail" ]] && { echo "boom" >&2; exit 7; }; touch "$dir/running"; exit 0 ;;
esac
exit 64
`;

interface Setup {
  dir: string;
  colimaHome: string;
}

function setup(opts: { running?: boolean; profile?: boolean; fail?: boolean; limaLog?: string; serial?: string }): Setup {
  const dir = mkdtempSync(join(tmpdir(), "watchdog-test-"));
  writeFileSync(join(dir, "colima"), STUB);
  chmodSync(join(dir, "colima"), 0o755);
  const colimaHome = join(dir, "colima-home");
  if (opts.profile !== false) {
    mkdirSync(join(colimaHome, "things-relay"), { recursive: true });
    writeFileSync(join(colimaHome, "things-relay", "colima.yaml"), "cpu: 1\n");
  }
  if (opts.limaLog) {
    mkdirSync(join(colimaHome, "_lima", "colima-things-relay"), { recursive: true });
    writeFileSync(join(colimaHome, "_lima", "colima-things-relay", "ha.stderr.log"), opts.limaLog);
  }
  if (opts.serial) {
    mkdirSync(join(colimaHome, "_lima", "colima-things-relay"), { recursive: true });
    writeFileSync(join(colimaHome, "_lima", "colima-things-relay", "serialv.log"), opts.serial);
  }
  if (opts.running) writeFileSync(join(dir, "running"), "");
  if (opts.fail) writeFileSync(join(dir, "fail"), "");
  return { dir, colimaHome };
}

function run(s: Setup): { status: number | null; out: string; calls: string[] } {
  const res = spawnSync("bash", [WATCHDOG], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: s.dir, COLIMA: join(s.dir, "colima"), COLIMA_HOME: s.colimaHome },
  });
  const callsFile = join(s.dir, "calls");
  const calls = existsSync(callsFile) ? readFileSync(callsFile, "utf8").trim().split("\n") : [];
  return { status: res.status, out: res.stdout + res.stderr, calls };
}

describe("relay-watchdog.sh", () => {
  const dirs: string[] = [];
  after(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  it("does nothing and says nothing while the VM runs", () => {
    const s = setup({ running: true });
    dirs.push(s.dir);
    const r = run(s);
    assert.equal(r.status, 0);
    assert.equal(r.out, "");
    assert.deepEqual(r.calls, ["status things-relay"]);
  });

  it("starts the stopped VM, and logs when and why", () => {
    const s = setup({
      limaLog: '{"level":"error","msg":"vz: guest stopped"}\n',
      serial: "[ 812.4] Out of memory: Killed process 913 (node)\n",
    });
    dirs.push(s.dir);
    const r = run(s);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.calls, ["status things-relay", "start things-relay --activate=false"]);
    assert.match(r.out, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d [+-]\d{4} relay VM things-relay is not running; starting it$/m);
    assert.match(r.out, /    \{"level":"error","msg":"vz: guest stopped"\}/);
    assert.match(r.out, /serialv\.log:\n    \[ 812\.4\] Out of memory: Killed process 913 \(node\)/);
    assert.match(r.out, /relay VM things-relay started/);
  });

  it("never creates a VM that the installer did not", () => {
    const s = setup({ profile: false });
    dirs.push(s.dir);
    const r = run(s);
    assert.equal(r.status, 0);
    assert.deepEqual(r.calls, ["status things-relay"]);
    assert.match(r.out, /does not exist; run deploy\/macos\/install-relay\.sh/);
  });

  it("reports a failed start with colima's exit code, for launchd to try again", () => {
    const s = setup({ fail: true });
    dirs.push(s.dir);
    const r = run(s);
    assert.equal(r.status, 7);
    assert.match(r.out, /could not start relay VM things-relay \(colima exited 7\)/);
  });
});

describe("com.thingsmcp.colima LaunchAgent", () => {
  const plist = readFileSync(PLIST, "utf8");
  const key = (name: string): string | undefined =>
    new RegExp(`<key>${name}</key>\\s*<([a-z]+)(?:/>|>([^<]*))`).exec(plist)?.slice(1, 3).map((v) => v ?? "").join(":");

  it("runs the watchdog at login and every minute", () => {
    assert.match(plist, /<string>@WATCHDOG@<\/string>/);
    assert.equal(key("RunAtLoad"), "true:");
    assert.equal(key("StartInterval"), "integer:60");
  });

  it("lets the VM outlive the script that started it", () => {
    assert.equal(key("AbandonProcessGroup"), "true:");
  });

  it("no longer runs colima itself under KeepAlive", () => {
    assert.equal(key("KeepAlive"), undefined);
    assert.doesNotMatch(plist, /@COLIMA@/);
  });
});
