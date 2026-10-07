#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import fs from "node:fs";

const LOG_PREFIX = "[codex-rotator]";

function log(message) {
  process.stderr.write(`${LOG_PREFIX} ${message}\n`);
}

function realpathOrNull(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return null;
  }
}

function resolveRealCodex() {
  const wrapperPath = realpathOrNull(process.argv[1]);
  const whichResult = spawnSync("which", ["-a", "codex"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  if (whichResult.error) {
    throw whichResult.error;
  }

  const candidates = (whichResult.stdout ?? "")
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .filter(Boolean);

  for (const candidate of candidates) {
    const resolvedCandidate = realpathOrNull(candidate);
    if (!resolvedCandidate) {
      continue;
    }

    if (wrapperPath && resolvedCandidate === wrapperPath) {
      continue;
    }

    return candidate;
  }

  throw new Error("Could not locate the real `codex` executable in PATH after excluding the wrapper");
}

function runRotatorJson(args) {
  const result = spawnSync("codex-rotator", [...args, "--json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
  });

  if (result.error) {
    return { ok: false, message: result.error.message, payload: null };
  }

  const stdout = result.stdout?.trim() ?? "";
  if (!stdout) {
    const stderr = result.stderr?.trim() ?? "";
    return {
      ok: false,
      message: stderr || `codex-rotator ${args.join(" ")} produced no JSON output`,
      payload: null,
    };
  }

  try {
    return { ok: true, message: null, payload: JSON.parse(stdout), exitCode: result.status ?? 0 };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "Failed to parse codex-rotator JSON output",
      payload: null,
    };
  }
}

function refreshLimits() {
  const result = runRotatorJson(["refresh", "limits", "--all"]);
  if (!result.ok) {
    throw new Error(`Limit refresh unavailable: ${result.message}`);
  }

  if (result.payload?.command !== "refresh-limits") {
    throw new Error("Limit refresh returned an unexpected payload");
  }

  if (result.payload.failed > 0) {
    log(
      `refreshed ${result.payload.completed}/${result.payload.total} accounts; ${result.payload.failed} failed`,
    );
  }
}

function rotateAccount() {
  const result = runRotatorJson(["rotate"]);
  if (!result.ok) {
    throw new Error(`Account selection unavailable: ${result.message}`);
  }

  if (result.payload?.command !== "rotate") {
    throw new Error("Account selection returned an unexpected payload");
  }

  if (result.payload.action === "switched") {
    if (result.payload.reason === "fallback" || result.payload.pool === "reserve") {
      log(`using reserve account ${result.payload.selectedAlias} for this codex run`);
    } else {
      log(`using ${result.payload.selectedAlias} for this codex run`);
    }
    return;
  }

  if (result.payload.action === "kept-current") {
    if (result.payload.reason === "fallback" || result.payload.pool === "reserve") {
      log(`keeping reserve account ${result.payload.selectedAlias} for this codex run`);
    } else {
      log(`keeping ${result.payload.selectedAlias} for this codex run`);
    }
    return;
  }

  throw new Error("No heavy-run-safe account matched the policy; Codex was not started");
}

function execRealCodex(realCodex) {
  const result = spawnSync(realCodex, process.argv.slice(2), {
    stdio: "inherit",
    env: {
      ...process.env,
      CODEX_ROTATOR_BYPASS: "1",
    },
  });

  if (result.error) {
    throw result.error;
  }

  if (result.signal) {
    process.kill(process.pid, result.signal);
    return;
  }

  process.exit(result.status ?? 1);
}

function main() {
  const realCodex = resolveRealCodex();

  if (process.env.CODEX_ROTATOR_BYPASS !== "1") {
    refreshLimits();
    rotateAccount();
  }

  execRealCodex(realCodex);
}

try {
  main();
} catch (error) {
  log(error instanceof Error ? error.message : "Codex launch failed");
  process.exitCode = 1;
}
