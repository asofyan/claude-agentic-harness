/**
 * harness-core — bagian yang dipakai bersama oleh MCP server, job runner, dan
 * Stop hook: lokasi project, file lock, penyimpanan plan & job.
 *
 * Tanpa dependensi (Node >= 18). Semua tulisan atomik (tmp + rename) dan
 * mutasi job/plan dilakukan di dalam file lock agar aman dipakai beberapa
 * sesi Claude sekaligus pada project yang sama.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULTS = { maxCalls: 40, maxSeconds: 3600, waitTimeoutSeconds: 120 };
export const ROLES = ["explore", "plan", "worker", "critic", "promoter", "support"];
export const STATUSES = ["running", "done", "failed", "blocked"];

export const projectDir = () =>
  process.env.HARNESS_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || process.cwd();
export const harnessDir = () => path.join(projectDir(), ".harness");
export const planPath = () => path.join(harnessDir(), "plan.json");
export const lockPath = () => path.join(harnessDir(), ".lock");
export const jobsDir = () => path.join(harnessDir(), "jobs");
export const jobPath = (id, ext) => path.join(jobsDir(), `${id}.${ext}`);

/** Directory berkas server ini (plugin root dipakai untuk agents/ & runner). */
export function moduleDir() {
  return path.dirname(fileURLToPath(import.meta.url));
}

export async function withLock(fn) {
  fs.mkdirSync(harnessDir(), { recursive: true });
  const deadline = Date.now() + 5000;
  let fd;
  for (;;) {
    try {
      fd = fs.openSync(lockPath(), "wx");
      break;
    } catch {
      if (Date.now() > deadline) throw new Error("harness: timeout menunggu file lock");
      try {
        if (Date.now() - fs.statSync(lockPath()).mtimeMs > 10_000) fs.unlinkSync(lockPath());
      } catch {
        /* lock sudah hilang */
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  try {
    return await fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(lockPath()); } catch { /* ignore */ }
  }
}

// ------------------------------------------------------------------ plan ---

export function loadPlan() {
  if (!fs.existsSync(planPath())) {
    throw new Error("Belum ada plan. Panggil harness_plan_open dulu (atau minta orchestrator membuat plan).");
  }
  return JSON.parse(fs.readFileSync(planPath(), "utf-8"));
}

export function savePlan(plan) {
  fs.mkdirSync(harnessDir(), { recursive: true });
  const tmp = planPath() + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(plan, null, 2));
  fs.renameSync(tmp, planPath());
}

// ------------------------------------------------------------------- job ---

export function saveJob(job) {
  fs.mkdirSync(jobsDir(), { recursive: true });
  const target = jobPath(job.id, "job.json");
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(job, null, 2));
  fs.renameSync(tmp, target);
}

export function loadJobs() {
  try {
    return fs
      .readdirSync(jobsDir())
      .filter((f) => f.endsWith(".job.json"))
      .map((f) => {
        try {
          return JSON.parse(fs.readFileSync(path.join(jobsDir(), f), "utf-8"));
        } catch {
          return undefined;
        }
      })
      .filter(Boolean)
      .sort((a, b) => a.startedAt - b.startedAt);
  } catch {
    return [];
  }
}

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

export function tailFile(file, maxBytes = 6000) {
  try {
    const size = fs.statSync(file).size;
    const start = Math.max(0, size - maxBytes);
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    return buf.toString("utf-8");
  } catch {
    return "";
  }
}

export function jobSummary(job) {
  const secs = Math.round(((job.endedAt ?? Date.now()) - job.startedAt) / 1000);
  const where = job.nodeId ? ` · node ${job.nodeId}` : "";
  const cost = job.costUsd != null ? ` · $${job.costUsd.toFixed(4)}` : "";
  return `[${job.status}] ${job.id} · ${job.agent}${where} · ${secs}s${cost}`;
}

/**
 * Tandai job selesai berdasarkan berkas hasil runner. Dipanggil di dalam
 * withLock supaya dua sesi Claude tidak menutup job yang sama.
 *
 * `claim: true` juga memindahkan <id>.result.json -> <id>.reported.json, jadi
 * hasil hanya dikirim sekali (dipakai Stop hook).
 */
export function finalizeJobs({ claim = false } = {}) {
  const finished = [];
  for (const job of loadJobs().filter((j) => j.status === "running")) {
    const resultFile = jobPath(job.id, "result.json");
    if (fs.existsSync(resultFile)) {
      let res = {};
      try {
        res = JSON.parse(fs.readFileSync(resultFile, "utf-8"));
      } catch {
        res = {};
      }
      const ok = (res.exitCode ?? 1) === 0 && !res.isError;
      job.status = ok ? "done" : "failed";
      job.exitCode = res.exitCode;
      job.endedAt = res.endedAt ?? Date.now();
      job.result = res.result ?? "";
      job.error = res.error ?? res.subtype ?? (ok ? undefined : `exit ${res.exitCode ?? "?"}`);
      job.costUsd = res.costUsd;
      job.usage = res.usage;
      job.numTurns = res.numTurns;
      job.sessionId = res.sessionId;
      saveJob(job);
      if (claim) {
        try {
          fs.renameSync(resultFile, jobPath(job.id, "reported.json"));
        } catch {
          /* sudah dipindah sesi lain */
        }
      }
      finished.push(job);
      continue;
    }
    // runner mati sebelum sempat menulis hasil (mis. dibunuh)
    if (job.pid && Date.now() - job.startedAt > 3000 && !pidAlive(job.pid)) {
      job.status = "failed";
      job.error = "runner berhenti tanpa menulis hasil";
      job.endedAt = Date.now();
      saveJob(job);
      finished.push(job);
    }
  }
  return finished;
}

/**
 * Hasil yang belum pernah dikirim (dipakai Stop hook). Klaim dilakukan dengan
 * rename atomik di dalam lock: satu hasil hanya sampai ke satu sesi.
 */
export function claimUnreported() {
  const claimed = [];
  for (const job of loadJobs()) {
    if (job.status === "running") continue;
    const pending = jobPath(job.id, "result.json");
    if (!fs.existsSync(pending)) continue;
    let res = {};
    try {
      res = JSON.parse(fs.readFileSync(pending, "utf-8"));
    } catch {
      res = {};
    }
    try {
      fs.renameSync(pending, jobPath(job.id, "reported.json"));
    } catch {
      continue; // sesi lain menang
    }
    claimed.push({ ...job, result: res.result ?? job.result ?? "", costUsd: res.costUsd });
  }
  return claimed;
}
