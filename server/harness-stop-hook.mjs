#!/usr/bin/env node
/**
 * harness-stop-hook — menyampaikan hasil job latar ke sesi Claude.
 *
 * Claude Code tidak punya saluran push ke percakapan, jadi padanan
 * `pi.sendMessage({ triggerTurn: true })` adalah hook Stop: saat giliran mau
 * berakhir, hook memeriksa job yang selesai lalu mengembalikan
 * `additionalContext` — percakapan berlanjut dan model melihat hasilnya.
 *
 * Jaminan:
 *   - setiap hasil dikirim paling banyak sekali (klaim = rename atomik di lock);
 *   - kegagalan apa pun tidak boleh menghentikan sesi (selalu exit 0);
 *   - proses anak (HARNESS_SUBAGENT=1) tidak pernah menerima hasil orang lain;
 *   - HARNESS_AUTOWAKE=0 mematikan pengiriman otomatis.
 */

import * as fs from "node:fs";
import { claimUnreported, finalizeJobs, jobSummary, withLock } from "./harness-core.mjs";

const readStdin = () =>
  new Promise((resolve) => {
    let raw = "";
    process.stdin.setEncoding("utf-8");
    process.stdin.on("data", (d) => {
      raw += d;
      if (raw.length > 200_000) raw = raw.slice(-100_000);
    });
    process.stdin.on("end", () => resolve(raw));
    process.stdin.on("error", () => resolve(raw));
  });

async function main() {
  if (process.env.HARNESS_AUTOWAKE === "0") return;
  if (process.env.HARNESS_SUBAGENT === "1") return; // job anak: jangan klaim hasil

  const input = JSON.parse((await readStdin()) || "{}");
  if (input.hook_event_name && input.hook_event_name !== "Stop") return;
  if (input.cwd && !process.env.HARNESS_PROJECT_DIR) process.env.HARNESS_PROJECT_DIR = input.cwd;
  if (!fs.existsSync(`${process.env.HARNESS_PROJECT_DIR ?? input.cwd ?? process.cwd()}/.harness/jobs`)) return;

  const claimed = await withLock(() => {
    const finished = finalizeJobs({ claim: true });
    return finished.length ? finished : claimUnreported();
  });
  if (!claimed.length) return;

  const chunks = claimed.map((job) => {
    const body =
      job.status === "done"
        ? (job.result || "(selesai tanpa keluaran teks)").slice(0, 2500)
        : `GAGAL: ${job.error ?? "tanpa alasan"}`;
    return `## ${jobSummary(job)}\n${body}`;
  });

  const text = [
    "HARNESS JOB SELESAI — hasil latar sudah tersedia. Lanjutkan plan.",
    "",
    ...chunks,
    "",
    "Berikutnya: harness_job_result <id> (hasil penuh) · harness_node_status (perbarui node) · harness_dispatch (lepas pekerjaan berikutnya).",
  ].join("\n");

  process.stdout.write(
    JSON.stringify({ hookSpecificOutput: { hookEventName: "Stop", additionalContext: text } }) + "\n",
  );
}

main()
  .catch(() => process.exit(0))
  .then(() => process.exit(0));
