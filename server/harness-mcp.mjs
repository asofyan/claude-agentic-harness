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

import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";

const SERVER_INFO = { name: "agentic-harness", version: "1.0.0" };
const DEFAULTS = { maxCalls: 40, maxSeconds: 3600 };
const ROLES = ["explore", "plan", "worker", "critic", "promoter", "support"];
const STATUSES = ["running", "done", "failed", "blocked"];

const projectDir = () =>
  process.env.HARNESS_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || process.cwd();
const harnessDir = () => path.join(projectDir(), ".harness");
const planPath = () => path.join(harnessDir(), "plan.json");
const lockPath = () => path.join(harnessDir(), ".lock");

// ------------------------------------------------------------ storage ---

async function withLock(fn) {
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
      } catch { /* lock sudah hilang */ }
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

function loadPlan() {
  if (!fs.existsSync(planPath())) {
    throw new Error("Belum ada plan. Panggil harness_plan_open dulu (atau minta orchestrator membuat plan).");
  }
  return JSON.parse(fs.readFileSync(planPath(), "utf-8"));
}

function savePlan(plan) {
  fs.mkdirSync(harnessDir(), { recursive: true });
  const tmp = planPath() + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(plan, null, 2));
  fs.renameSync(tmp, planPath());
}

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
          "cek pressure (harness_plan_status), tutup dengan harness_plan_report.",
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
