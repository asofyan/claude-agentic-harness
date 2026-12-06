#!/usr/bin/env node
/**
 * harness-runner — satu job latar: jalankan `claude -p`, catat log, tulis hasil.
 *
 * Dipanggil detached oleh harness_dispatch:
 *   node harness-runner.mjs <spec.json>
 *
 * spec = { command, args, cwd, env, logPath, resultPath }
 *
 * Berkas hasil (<resultPath>) selalu ditulis sekali di akhir, termasuk saat
 * proses gagal atau dibunuh, sehingga pemantau tidak perlu bergantung pada pid.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";

const spec = JSON.parse(fs.readFileSync(process.argv[2], "utf-8"));
const logFd = fs.openSync(spec.logPath, "a");
let finished = false;

function finish(exitCode, extra) {
  if (finished) return;
  finished = true;
  const payload = { exitCode, ...extra, endedAt: Date.now() };
  const tmp = spec.resultPath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
  fs.renameSync(tmp, spec.resultPath);
  try {
    fs.closeSync(logFd);
  } catch {
    /* ignore */
  }
}

/** Ambil objek hasil dari keluaran `--output-format json` (satu objek, boleh berbaris). */
function parseResult(text) {
  const trimmed = text.trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object") return parsed;
  } catch {
    /* bukan satu objek utuh: cari baris terakhir yang valid */
  }
  const lines = trimmed.split("\n").filter((l) => l.trim().startsWith("{"));
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      /* lanjut ke baris sebelumnya */
    }
  }
  return null;
}

let child;
try {
  child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
} catch (err) {
  finish(1, { isError: true, result: "", error: `spawn gagal: ${err.message}` });
  process.exit(1);
}

let stdout = "";
let stderr = "";
child.stdout.on("data", (chunk) => {
  try {
    fs.writeSync(logFd, chunk);
  } catch {
    /* ignore */
  }
  stdout += chunk;
  if (stdout.length > 4_000_000) stdout = stdout.slice(-2_000_000);
});
child.stderr.on("data", (chunk) => {
  try {
    fs.writeSync(logFd, chunk);
  } catch {
    /* ignore */
  }
  stderr += chunk;
  if (stderr.length > 200_000) stderr = stderr.slice(-100_000);
});

child.on("error", (err) => finish(1, { isError: true, result: "", error: `spawn gagal: ${err.message}` }));
child.on("close", (code) => {
  const parsed = parseResult(stdout);
  const tail = stderr.slice(-4000);
  if (!parsed) {
    finish(code ?? 1, {
      isError: true,
      result: stdout.slice(-4000),
      error: `keluaran bukan JSON hasil (exit ${code})`,
      stderr: tail,
    });
  } else {
    finish(code ?? 1, {
      isError: Boolean(parsed.is_error),
      subtype: parsed.subtype,
      result: parsed.result ?? "",
      costUsd: parsed.total_cost_usd,
      usage: parsed.usage,
      numTurns: parsed.num_turns,
      sessionId: parsed.session_id,
      stderr: tail,
    });
  }
  process.exit(0);
});
