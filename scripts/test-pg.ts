/**
 * 在一次性临时 PostgreSQL 实例上运行 PgWorkflowStore 真库回归测试，结束后自动停库清理。
 *   npm run test:pg
 * 已有 PostgreSQL 时也可直接：AIGC_WORKFLOW_PG_URL=postgres://... node --import tsx --test test/pg-store.test.ts
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let lcAll = "en_US.UTF-8";
const run = (cmd: string, args: string[]) =>
  execFileSync(cmd, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LC_ALL: lcAll } }).toString();

try {
  run("initdb", ["--version"]);
} catch {
  console.error(
    "initdb not found on PATH; install PostgreSQL (e.g. brew install postgresql) or set AIGC_WORKFLOW_PG_URL and run test/pg-store.test.ts directly.",
  );
  process.exit(1);
}

const data = mkdtempSync(join(tmpdir(), "aigc-wf-pgdata-"));
const sock = mkdtempSync(process.platform === "win32" ? join(tmpdir(), "wfpg-") : "/tmp/wfpg-");
const port = String(16432 + Math.floor(Math.random() * 1000));
let started = false;
let code = 1;
try {
  let initArgs = ["-D", data, "-U", "postgres", "--auth=trust", "-E", "UTF8", "--locale=en_US.UTF-8"];
  try {
    run("initdb", initArgs);
  } catch {
    rmSync(data, { recursive: true, force: true });
    lcAll = "C";
    initArgs = ["-D", data, "-U", "postgres", "--auth=trust", "-E", "UTF8", "--locale=C"];
    run("initdb", initArgs);
  }
  try {
    run("pg_ctl", [
      "-D",
      data,
      "-l",
      join(data, "server.log"),
      "-w",
      "-o",
      `-p ${port} -k ${sock} -c listen_addresses=''`,
      "start",
    ]);
  } catch (e) {
    const log = join(data, "server.log");
    console.error(
      "PostgreSQL failed to start:\n" +
        (existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(-20).join("\n") : (e as Error).message),
    );
    throw e;
  }
  started = true;
  console.log(`temporary PostgreSQL on ${sock} port ${port} (locale ${lcAll})`);
  const url = `postgresql://postgres@/postgres?host=${encodeURIComponent(sock)}&port=${port}`;
  const r = spawnSync(process.execPath, ["--import", "tsx", "--test", "test/pg-store.test.ts"], {
    stdio: "inherit",
    env: { ...process.env, AIGC_WORKFLOW_PG_URL: url },
    timeout: 180_000,
    killSignal: "SIGKILL",
  });
  if (r.error || r.signal) console.error(`test run aborted: ${r.error?.message ?? r.signal}`);
  code = r.status ?? 1;
} finally {
  if (started) {
    try {
      run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]);
    } catch (e) {
      console.error("pg_ctl stop failed:", (e as Error).message);
    }
  }
  rmSync(data, { recursive: true, force: true });
  rmSync(sock, { recursive: true, force: true });
}
process.exit(code);
