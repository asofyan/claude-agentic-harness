#!/usr/bin/env node
/**
 * agentic-harness MCP server — port Claude Code dari pi-agentic-harness
 * (extensions/index.ts). Tanpa dependensi: JSON-RPC 2.0 lewat stdio
 * (newline-delimited), cukup untuk initialize / tools/list / tools/call.
 *
 * Tools (sama dengan versi pi):
 *   harness_plan_open    mulai/atur ulang satu plan aktif per project
 *   harness_add_node     tambah node (explore/plan/worker/critic/promoter/support)
 *   harness_node_status  transisi status node + bukti + tagih budget
 *   harness_plan_status  snapshot: node, completion, pressure, guidance
 *   harness_plan_report  finalisasi: tulis .harness/report.md
 *
 * Penyimpanan: <project>/.harness/plan.json + report.md (atomik + file lock,
 * aman untuk beberapa sesi Claude yang memakai project yang sama).
 * <project> = $HARNESS_PROJECT_DIR || $CLAUDE_PROJECT_DIR || process.cwd().
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import {
  DEFAULTS,
  ROLES,
  STATUSES,
  finalizeJobs,
  harnessDir,
  jobPath,
  jobSummary,
  jobsDir,
  loadJobs,
  loadPlan,
  moduleDir,
  planPath,
  projectDir,
  saveJob,
  savePlan,
  tailFile,
  withLock,
} from "./harness-core.mjs";

const SERVER_INFO = { name: "agentic-harness", version: "1.1.0" };

function pressureOf(plan) {
  const b = plan.budget;
  return Math.max(b.callsUsed / b.maxCalls, (Date.now() - b.startedAt) / 1000 / b.maxSeconds);
}

function guidance(p) {
  if (p >= 1.0) return "HALT: budget habis. Berhenti, laporkan hasil parsial.";
  if (p > 0.9) return "DEGRADE: lewati LLM judge/critic mahal; pakai cek deterministik (test/lint) saja.";
  if (p > 0.7) return "WASPADA: hemat. Prioritaskan node kritikal; hindari riset ekspansif.";
  return "OK: jalankan plan penuh.";
}

function snapshot(plan = loadPlan()) {
  const nodes = Object.values(plan.nodes);
  const done = nodes.filter((n) => n.status === "done").length;
  const p = pressureOf(plan);
  const ready = nodes
    .filter((n) => n.status === "pending" && n.deps.every((d) => plan.nodes[d]?.status === "done"))
    .map((n) => n.id);
  return {
    planId: plan.id,
    goal: plan.goal,
    projectDir: projectDir(),
    nodes: nodes.map((n) => ({
      id: n.id, role: n.role, status: n.status, task: n.task, deps: n.deps,
      acceptance: n.acceptance, note: n.note,
    })),
    done,
    total: nodes.length,
    pct: nodes.length ? Math.round((done / nodes.length) * 100) : 0,
    ready,
    failed: nodes.filter((n) => n.status === "failed").map((n) => n.id),
    blocked: nodes.filter((n) => n.status === "blocked").map((n) => n.id),
    pressure: Number(p.toFixed(3)),
    guidance: guidance(p),
    budget: { callsUsed: plan.budget.callsUsed, maxCalls: plan.budget.maxCalls },
  };
}

// -------------------------------------------------------------- tools ---

// ------------------------------------------------------- detach: dispatch ---

/** Frontmatter minimal dari agents/*.md (hanya yang dipakai runner). */
function parseAgent(name) {
  const file = path.join(moduleDir(), "..", "agents", `${name}.md`);
  if (!fs.existsSync(file)) {
    throw new Error(`agent tak dikenal: "${name}" — tidak ada ${path.basename(file)} di agents/.`);
  }
  const raw = fs.readFileSync(file, "utf-8");
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  const fm = {};
  let body = raw;
  if (m) {
    body = m[2];
    for (const line of m[1].split("\n")) {
      const i = line.indexOf(":");
      if (i > 0) fm[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
  }
  const list = (v) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined);
  const spec = { description: fm.description || `agent ${name}`, prompt: body.trim() };
  if (fm.model) spec.model = fm.model;
  if (fm.tools) spec.tools = list(fm.tools);
  if (fm.disallowedTools) spec.disallowedTools = list(fm.disallowedTools);
  if (fm.permissionMode) spec.permissionMode = fm.permissionMode;
  if (fm.maxTurns) spec.maxTurns = Number(fm.maxTurns);
  return { name, spec };
}

/**
 * Lepas satu job: satu proses `claude -p` detached, dicatat di .harness/jobs.
 * Tidak menunggu; hasil dibaca dari <id>.result.json (ditulis harness-runner).
 */
function spawnJob(task) {
  if (!task?.agent || !task?.task) throw new Error("tiap task wajib punya agent & task");
  const { name, spec } = parseAgent(task.agent);
  fs.mkdirSync(jobsDir(), { recursive: true });

  const id = `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const agentsFile = jobPath(id, "agents.json");
  fs.writeFileSync(agentsFile, JSON.stringify({ [name]: spec }, null, 2));

  const model = (task.model || spec.model || "").trim();
  const mode = task.permissionMode || spec.permissionMode || process.env.HARNESS_PERMISSION_MODE || "acceptEdits";
  const args = [
    "-p",
    "--output-format", "json",
    "--no-session-persistence",
    "--agent", name,
    "--agents", agentsFile,
    "--permission-mode", mode,
  ];
  if (model) args.push("--model", model);
  args.push(task.task);

  const specPath = jobPath(id, "spec.json");
  fs.writeFileSync(
    specPath,
    JSON.stringify(
      {
        command: process.env.HARNESS_CLAUDE_BIN || "claude",
        args,
        cwd: task.cwd || projectDir(),
        env: {
          ...process.env,
          HARNESS_SUBAGENT: "1",
          HARNESS_JOB: id,
          HARNESS_AGENT: name,
          HARNESS_PROJECT_DIR: projectDir(),
        },
        logPath: jobPath(id, "log"),
        resultPath: jobPath(id, "result.json"),
      },
      null,
      2,
    ),
  );

  const runner = path.join(moduleDir(), "harness-runner.mjs");
  const child = spawn(process.execPath, [runner, specPath], {
    cwd: projectDir(),
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();

  const job = {
    id,
    nodeId: task.nodeId,
    agent: name,
    task: task.task,
    cwd: task.cwd || projectDir(),
    model: model || undefined,
    status: "running",
    pid: child.pid,
    startedAt: Date.now(),
  };
  saveJob(job);
  return job;
}

const TOOLS = [
  {
    name: "harness_plan_open",
    description:
      "Mulai (atau reset) plan aktif untuk project ini. Goal = satu kalimat hasil akhir. " +
      "Fase: explore -> plan -> worker -> critic -> promoter. Gunakan di awal tugas non-trivial sebelum mendelegasikan.",
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string", description: "Hasil akhir yang ingin dicapai, satu kalimat." },
        reset: { type: "boolean", description: "true = buang plan lama & mulai baru (wajib bila plan lain masih ada)." },
        maxCalls: { type: "number", description: "Budget unit kerja (default 40)." },
        maxSeconds: { type: "number", description: "Budget waktu dalam detik (default 3600)." },
      },
      required: ["goal"],
    },
    run: (a) =>
      withLock(() => {
        if (process.env.HARNESS_SUBAGENT === "1") {
          throw new Error(
            "SUBAGENT GUARD: plan dimiliki orchestrator — jangan buka/reset. " +
              "Pakai harness_plan_status untuk melihat node, lalu tandai node Anda lewat harness_node_status.",
          );
        }
        if (fs.existsSync(planPath()) && !a.reset) {
          const old = loadPlan();
          const open = Object.values(old.nodes).filter((n) => n.status !== "done").length;
          if (open > 0) {
            throw new Error(
              `Plan ${old.id} ("${old.goal}") masih punya ${open} node belum done. ` +
                "Lanjutkan plan itu (harness_plan_status) atau panggil ulang dengan reset=true.",
            );
          }
        }
        const now = Date.now();
        const plan = {
          id: `plan-${now.toString(36)}`,
          goal: a.goal,
          createdAt: now,
          nodes: {},
          trace: [],
          budget: {
            maxCalls: a.maxCalls ?? DEFAULTS.maxCalls,
            callsUsed: 0,
            maxSeconds: a.maxSeconds ?? DEFAULTS.maxSeconds,
            startedAt: now,
          },
        };
        savePlan(plan);
        return `Plan dibuka: ${plan.id}\n${JSON.stringify(snapshot(plan), null, 2)}`;
      }),
  },
  {
    name: "harness_add_node",
    description: "Tambah satu node (unit kerja) ke plan: role fase, dependensi, dan kriteria terima (acceptance).",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: { type: "string", description: "id unik node, kebab-case (mis. impl-auth)." },
        role: { type: "string", enum: ROLES },
        task: { type: "string", description: "Apa yang harus dikerjakan node ini." },
        deps: { type: "array", items: { type: "string" }, description: "nodeId yang harus done lebih dulu." },
        acceptance: { type: "string", description: "Kriteria terima / bukti selesai (mis. test hijau)." },
        agent: { type: "string", description: "Subagent yang akan mengerjakan (mis. agentic-harness:fixer)." },
      },
      required: ["nodeId", "role", "task"],
    },
    run: (a) =>
      withLock(() => {
        if (!ROLES.includes(a.role)) throw new Error(`role tidak valid: ${a.role} (pilih: ${ROLES.join(", ")})`);
        const plan = loadPlan();
        if (plan.nodes[a.nodeId]) return `Node ${a.nodeId} sudah ada — skip.\n${JSON.stringify(snapshot(plan))}`;
        const deps = a.deps ?? [];
        // deps wajib sudah ada -> graph selalu asiklik secara konstruksi
        for (const d of deps) {
          if (d === a.nodeId) throw new Error(`node tidak boleh bergantung pada dirinya sendiri: ${d}`);
          if (!plan.nodes[d]) throw new Error(`deps tak dikenal: ${d} (tambahkan node itu lebih dulu)`);
        }
        plan.nodes[a.nodeId] = {
          id: a.nodeId, role: a.role, task: a.task, deps,
          acceptance: a.acceptance, agent: a.agent, status: "pending",
        };
        savePlan(plan);
        return `Node ${a.nodeId} (${a.role}) ditambahkan.\n${JSON.stringify(snapshot(plan))}`;
      }),
  },
  {
    name: "harness_node_status",
    description:
      "Transisi status node: running -> done | failed | blocked. note WAJIB berisi bukti (path:line, output test) " +
      "atau alasan. failed = sertakan kelas error: transient | tool_misuse | missing_info | fatal. " +
      "Tagih 1 unit budget per panggilan.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: { type: "string" },
        status: { type: "string", enum: STATUSES },
        note: { type: "string", description: "Bukti / alasan singkat (wajib)." },
        evidence: { type: "string", description: "Bukti detail opsional." },
        errorClass: { type: "string", enum: ["transient", "tool_misuse", "missing_info", "fatal"] },
      },
      required: ["nodeId", "status", "note"],
    },
    run: (a) =>
      withLock(() => {
        if (!STATUSES.includes(a.status)) throw new Error(`status tidak valid: ${a.status}`);
        if (!a.note?.trim()) throw new Error("note wajib diisi (bukti atau alasan).");
        if (a.status === "failed" && !a.errorClass) {
          throw new Error("status failed wajib menyertakan errorClass (transient | tool_misuse | missing_info | fatal).");
        }
        const plan = loadPlan();
        const node = plan.nodes[a.nodeId];
        if (!node) throw new Error(`node tak dikenal: ${a.nodeId}`);
        const warn = [];
        if (a.status === "running") {
          const pending = node.deps.filter((d) => plan.nodes[d]?.status !== "done");
          if (pending.length) warn.push(`PERINGATAN: deps belum done: ${pending.join(", ")}`);
        }
        node.status = a.status;
        node.note = a.note;
        if (a.evidence) node.evidence = a.evidence;
        if (a.errorClass) node.errorClass = a.errorClass;
        plan.budget.callsUsed += 1;
        plan.trace.push({ ts: Date.now(), nodeId: node.id, status: a.status, note: a.note, errorClass: a.errorClass });
        savePlan(plan);
        return [`Node ${a.nodeId} -> ${a.status}.`, ...warn, JSON.stringify(snapshot(plan))].join("\n");
      }),
  },
  {
    name: "harness_plan_status",
    description: "Snapshot plan aktif: semua node + status, node siap jalan (ready), completion %, pressure budget, guidance degradasi.",
    inputSchema: { type: "object", properties: {} },
    run: () => "Plan aktif:\n" + JSON.stringify(snapshot(), null, 2),
  },
  {
    name: "harness_plan_report",
    description:
      "Finalisasi: tulis .harness/report.md (goal, node, status, bukti, budget, trace). " +
      "Dipakai verifikasi akhir dan fase promoter.",
    inputSchema: {
      type: "object",
      properties: {
        outcome: { type: "string", description: "Hasil akhir / keputusan (ok, failed_verify, partial, ...)." },
        communicate: { type: "boolean", description: "true = tambahkan seksi draft komunikasi (promoter)." },
      },
    },
    run: (a) =>
      withLock(() => {
        const plan = loadPlan();
        const s = snapshot(plan);
        const fmt = (t) => new Date(t).toISOString().replace("T", " ").slice(0, 19);
        const lines = [
          `# Harness Report — ${s.planId}`,
          "",
          `**Goal:** ${s.goal}`,
          `**Outcome:** ${a.outcome ?? "—"}`,
          `**Completion:** ${s.pct}% (${s.done}/${s.total}) — budget ${s.budget.callsUsed}/${s.budget.maxCalls}, pressure ${s.pressure.toFixed(2)}`,
          "",
          "## Nodes",
          "",
          ...Object.values(plan.nodes).map(
            (n) =>
              `- [${n.status}] \`${n.id}\` (${n.role})${n.note ? ` — ${n.note}` : ""}` +
              `${n.deps.length ? ` (deps: ${n.deps.join(", ")})` : ""}` +
              `${n.evidence ? `\n  - bukti: ${n.evidence}` : ""}`,
          ),
          "",
          "## Trace",
          "",
          ...plan.trace.map((t) => `- ${fmt(t.ts)} \`${t.nodeId}\` → ${t.status}${t.errorClass ? ` [${t.errorClass}]` : ""}${t.note ? ` — ${t.note}` : ""}`),
          "",
          `**Guidance:** ${s.guidance}`,
        ];
        if (a.communicate) {
          lines.push("", "## Komunikasi (promoter)", "", "- (menunggu draf promoter: changelog / release note / announcement)");
        }
        const out = lines.join("\n") + "\n";
        fs.writeFileSync(path.join(harnessDir(), "report.md"), out);
        return out;
      }),
  },
];

TOOLS.push(
  {
    name: "harness_dispatch",
    description:
      "Lepas subagent sebagai job LATAR (proses `claude -p` terpisah, detached) dan balas seketika — turn tidak menunggu. " +
      "Hasil dikirim otomatis lewat hook Stop sebagai pesan 'HARNESS JOB SELESAI' saat giliran berakhir, juga saat sesi dibuka lagi. " +
      "Pakai ini alih-alih Agent tool bila langkah berikutnya tidak membutuhkan hasilnya sekarang.",
    inputSchema: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          description: "Daftar job yang dilepas bersamaan.",
          items: {
            type: "object",
            properties: {
              agent: { type: "string", description: "Nama agent di agents/ (mis. explorer, fixer, oracle)." },
              task: { type: "string", description: "Tugas lengkap untuk agent itu." },
              nodeId: { type: "string", description: "Node plan yang diwakili job ini (otomatis ditandai running)." },
              cwd: { type: "string", description: "Direktori kerja job (default: project dir)." },
              model: { type: "string", description: "Override model (default dari definisi agent)." },
              permissionMode: { type: "string", description: "Override permission mode (default acceptEdits)." },
            },
            required: ["agent", "task"],
          },
        },
      },
      required: ["tasks"],
    },
    run: (a) =>
      withLock(() => {
        if (process.env.HARNESS_SUBAGENT === "1") {
          throw new Error(
            "SUBAGENT GUARD: job latar hanya boleh dilepas orchestrator. Kerjakan tugas Anda langsung; " +
              "laporkan hasil dan bukti di balasan akhir.",
          );
        }
        if (!a.tasks?.length) throw new Error("tasks kosong");
        const plan = fs.existsSync(planPath()) ? loadPlan() : undefined;
        const jobs = [];
        const warnings = [];
        for (const task of a.tasks) {
          const job = spawnJob(task);
          jobs.push(job);
          if (!task.nodeId) continue;
          const node = plan?.nodes[task.nodeId];
          if (!node) {
            warnings.push(`nodeId "${task.nodeId}" tidak ada di plan — job tetap dilepas`);
            continue;
          }
          node.status = "running";
          node.note = `job ${job.id} dilepas (latar)`;
          plan.trace.push({ ts: Date.now(), nodeId: node.id, status: "running", note: node.note });
        }
        if (plan) savePlan(plan);
        return [
          `Dilepas ${jobs.length} job latar. Turn TIDAK menunggu — lanjutkan pekerjaan lain sekarang.`,
          "",
          ...jobs.map((j) => `- ${jobSummary(j)}`),
          ...warnings.map((w) => `- peringatan: ${w}`),
          "",
          "Hasil dikirim otomatis saat giliran berakhir (hook Stop) · cek kapan saja: harness_jobs · tunggu eksplisit: harness_wait.",
        ].join("\n");
      }),
  },
  {
    name: "harness_jobs",
    description: "Daftar job latar (running/done/failed) + ekor log opsional. Cek murah, tidak menunggu.",
    inputSchema: {
      type: "object",
      properties: {
        all: { type: "boolean", description: "true = tampilkan semua job, bukan 12 terakhir." },
        tailLines: { type: "number", description: "Baris ekor log per job (default 0)." },
      },
    },
    run: async (a) => {
      await withLock(() => finalizeJobs());
      const jobs = loadJobs();
      if (!jobs.length) return "Belum ada job latar di project ini.";
      const shown = a.all ? jobs : jobs.slice(-12);
      const tailLines = Math.max(0, Math.min(40, a.tailLines ?? 0));
      const blocks = shown.map((job) => {
        const head = `${jobSummary(job)} · ${String(job.task).replace(/\s+/g, " ").slice(0, 90)}`;
        if (!tailLines) return head;
        const tail = tailFile(jobPath(job.id, "log"))
          .split("\n")
          .filter((l) => l.trim())
          .slice(-tailLines)
          .join("\n");
        return `${head}\n${tail}`;
      });
      const running = jobs.filter((j) => j.status === "running").length;
      return [`${jobs.length} job (${running} jalan, ${jobs.length - running} selesai)`, "", ...blocks].join("\n");
    },
  },
  {
    name: "harness_job_result",
    description: "Hasil satu job latar: status, durasi, biaya, dan keluaran akhir. Job yang masih jalan membalas ekor log.",
    inputSchema: {
      type: "object",
      properties: { jobId: { type: "string", description: "id job, mis. job-m1x2abcd." } },
      required: ["jobId"],
    },
    run: async (a) => {
      await withLock(() => finalizeJobs());
      const job = loadJobs().find((j) => j.id === a.jobId);
      if (!job) throw new Error(`job tak dikenal: ${a.jobId}`);
      const header = [
        jobSummary(job),
        `agent: ${job.agent}${job.model ? ` (${job.model})` : ""}`,
        `tugas: ${job.task}`,
      ].join("\n");
      if (job.status === "running") {
        const tail = tailFile(jobPath(job.id, "log"), 3000);
        return `${header}\n\nMASIH JALAN. Ekor log:\n${tail || "(belum ada keluaran)"}`;
      }
      const meta = [
        job.costUsd != null ? `biaya: $${job.costUsd.toFixed(6)}` : undefined,
        job.numTurns != null ? `${job.numTurns} giliran` : undefined,
        job.sessionId ? `sesi: ${job.sessionId}` : undefined,
      ]
        .filter(Boolean)
        .join(" · ");
      const body = job.status === "done" ? job.result || "(tanpa keluaran teks)" : `GAGAL: ${job.error ?? "tanpa alasan"}`;
      return `${header}${meta ? `\n${meta}` : ""}\n\n${String(body).slice(0, 8000)}`;
    },
  },
  {
    name: "harness_job_cancel",
    description: "Hentikan satu job latar (SIGTERM ke seluruh grup prosesnya) dan tandai gagal-dibatalkan.",
    inputSchema: {
      type: "object",
      properties: { jobId: { type: "string", description: "id job yang dihentikan." } },
      required: ["jobId"],
    },
    run: (a) =>
      withLock(() => {
        const job = loadJobs().find((j) => j.id === a.jobId);
        if (!job) throw new Error(`job tak dikenal: ${a.jobId}`);
        if (job.status !== "running") return `Job ${job.id} sudah ${job.status} — tidak ada yang dibatalkan.`;
        if (job.pid) {
          try {
            process.kill(-job.pid, "SIGTERM");
          } catch {
            try {
              process.kill(job.pid, "SIGTERM");
            } catch {
              /* sudah mati */
            }
          }
        }
        job.status = "failed";
        job.error = "dibatalkan";
        job.endedAt = Date.now();
        saveJob(job);
        return `Job ${job.id} dibatalkan.`;
      }),
  },
  {
    name: "harness_wait",
    description:
      "Tunggu (blokir) sampai job latar selesai — pakai hanya bila hasilnya dibutuhkan di langkah berikutnya. " +
      "Tanpa jobIds: menunggu semua job yang sedang jalan. any=true: selesai bila satu saja selesai. " +
      "Timeout default 120 detik (maks 600); sisa job tetap dikirim hook Stop saat giliran berakhir.",
    inputSchema: {
      type: "object",
      properties: {
        jobIds: { type: "array", items: { type: "string" }, description: "Job yang ditunggu (default: semua yang jalan)." },
        any: { type: "boolean", description: "true = cukup satu job selesai." },
        timeoutSeconds: { type: "number", description: "Batas tunggu (default 120, maks 600)." },
      },
    },
    run: async (a) => {
      const limit = Math.min(600, Math.max(1, a.timeoutSeconds ?? DEFAULTS.waitTimeoutSeconds)) * 1000;
      const deadline = Date.now() + limit;
      for (;;) {
        const finished = await withLock(() => finalizeJobs());
        const jobs = loadJobs();
        const watched = a.jobIds?.length ? jobs.filter((j) => a.jobIds.includes(j.id)) : jobs;
        const pending = watched.filter((j) => j.status === "running");
        const done = watched.filter((j) => j.status !== "running");
        const satisfied = a.any ? done.length > 0 : pending.length === 0;
        if (!watched.length) return "Tidak ada job yang ditunggu.";
        if (satisfied || Date.now() > deadline) {
          const header = satisfied
            ? `Selesai: ${done.length} job (${finished.length} baru ditutup).`
            : `TIMEOUT setelah ${Math.round(limit / 1000)}s — ${pending.length} job masih jalan: ${pending.map((j) => j.id).join(", ")}.`;
          return [
            header,
            "",
            ...done.map((j) => `${jobSummary(j)}\n${String(j.status === "done" ? j.result : `GAGAL: ${j.error}`).slice(0, 1200)}`),
          ].join("\n");
        }
        await new Promise((r) => setTimeout(r, 400));
      }
    },
  },
);


// ------------------------------------------------------------ JSON-RPC ---

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const fail = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

async function handle(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  switch (method) {
    case "initialize":
      return reply(id, {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          "Harness plan → execute → verify → communicate. Buka plan (harness_plan_open), susun DAG " +
          "(harness_add_node), tiap pengerja menandai node-nya sendiri (harness_node_status) dengan bukti, " +
          "cek pressure (harness_plan_status), tutup dengan harness_plan_report. Untuk pekerjaan paralel " +
          "tanpa hasil yang dibutuhkan di langkah berikutnya, pakai harness_dispatch (job latar, tidak " +
          "memblokir); hasilnya dikirim otomatis oleh hook Stop saat giliran berakhir.",
      });
    case "ping":
      return reply(id, {});
    case "tools/list":
      return reply(id, { tools: TOOLS.map(({ run, ...t }) => t) });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === params?.name);
      if (!tool) return fail(id, -32602, `tool tak dikenal: ${params?.name}`);
      try {
        const text = await tool.run(params.arguments ?? {});
        return reply(id, { content: [{ type: "text", text }] });
      } catch (err) {
        return reply(id, { content: [{ type: "text", text: `harness: ${err.message}` }], isError: true });
      }
    }
    default:
      if (isRequest) return fail(id, -32601, `method tidak didukung: ${method}`);
  }
}

// Proses pesan satu per satu sesuai urutan datang (snapshot tidak boleh
// mendahului mutasi yang dikirim lebih dulu).
let queue = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return fail(null, -32700, "parse error");
  }
  queue = queue
    .then(() => handle(msg))
    .catch((err) => msg.id != null && fail(msg.id, -32603, String(err?.message ?? err)));
});
