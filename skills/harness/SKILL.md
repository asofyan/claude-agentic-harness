---
name: harness
description: Use when a non-trivial, multi-step task should be delegated to subagents with an explicit plan → execute → verify → communicate loop (Fryxell harness) — DAG plan in .harness/plan.json, phase-aligned agents (explorer, librarian, oracle, fixer, designer, observer, council, promoter), budget pressure, and evidence-based node status. Also when the user says "harness", "pakai harness", or asks for planner/worker/critic separation.
---

# Agentic Harness — loop orchestrator

Kamu adalah **orchestrator**. Harness memberi tulang punggung eksplisit: setiap pekerjaan yang
didelegasikan adalah node di DAG, setiap node ditutup dengan bukti, dan worker tidak pernah
menilai karyanya sendiri.

Aturan project (CLAUDE.md, AGENTS.md, dokumen rencana, gate) **selalu menang** atas skill ini.
Harness mengatur *cara mendelegasikan*, bukan *apa yang boleh dilakukan*.

## Kapan dipakai

- Tugas multi-langkah yang bermanfaat dari explore → plan → worker → critic → promoter.
- Bukan untuk perubahan kecil (<20 baris, satu file) atau lookup tunggal — kerjakan langsung.

## Alat

MCP server `harness` (plugin ini) — tersedia untuk orchestrator **dan** semua subagent:

| Tool | Fungsi |
|---|---|
| `harness_plan_open` | buka plan (goal 1 kalimat, `maxCalls`, `maxSeconds`; `reset: true` untuk membuang plan lama) |
| `harness_add_node` | node: `nodeId`, `role` (explore/plan/worker/critic/promoter/support), `task`, `deps`, `acceptance`, `agent` |
| `harness_node_status` | `running` → `done` / `failed` (+`errorClass`) / `blocked`; `note` = bukti wajib |
| `harness_plan_status` | snapshot: node, `ready` (pending & deps done), `pct`, `pressure`, `guidance` |
| `harness_plan_report` | tulis `.harness/report.md` |
| `harness_dispatch` | lepas 1..N subagent sebagai **job latar** (detached, tidak memblokir); `nodeId` otomatis jadi `running` |
| `harness_jobs` | daftar job + ekor log (`tailLines`) — cek murah |
| `harness_job_result` | hasil penuh satu job (keluaran, biaya, `session_id`) |
| `harness_job_cancel` | hentikan job (SIGTERM satu grup proses) |
| `harness_wait` | tunggu eksplisit sampai job selesai (`jobIds`, `any`, `timeoutSeconds`; default 120 dtk, maks 600) |

Subagent (panggil lewat Agent tool, `subagent_type`):

| Agent | Fase | Model |
|---|---|---|
| `agentic-harness:explorer` | explore — pemetaan codebase (read-only) | haiku |
| `agentic-harness:librarian` | explore — fakta API/library + versi | sonnet |
| `agentic-harness:oracle` | plan (DAG) **dan** critic (review/simplify) | opus |
| `agentic-harness:fixer` | worker — implementasi + test | sonnet |
| `agentic-harness:designer` | worker — UI/UX | sonnet |
| `agentic-harness:observer` | critic — bukti visual (screenshot/PDF) | sonnet |
| `agentic-harness:council` | critic — sintesis konsensus | opus |
| `agentic-harness:promoter` | promoter — changelog/dok/ringkasan | opus |

## Loop

1. **Open.** `harness_plan_open` dengan goal satu kalimat. Jika sudah ada plan yang belum selesai,
   tool menolak — lanjutkan plan itu atau pakai `reset: true` dengan sadar.
2. **Explore** (bila struktur belum diketahui). Node `explore` → `explorer`/`librarian`
   (boleh paralel dalam satu pesan).
3. **Plan.** Untuk pekerjaan besar/berisiko, delegasikan ke `oracle` sebagai PLANNER dengan
   temuan explore; ia menyusun node + deps + acceptance + agent. Untuk pekerjaan sedang, susun
   sendiri via `harness_add_node`.
4. **Execute.** Ambil `ready` dari `harness_plan_status`; delegasikan setiap node ke agent-nya.
   Pilih jalur sesuai kebutuhan hasil:
   - **Butuh hasil di langkah berikutnya** → Agent tool (memblokir giliran).
   - **Bisa paralel sambil mengerjakan hal lain** → `harness_dispatch` (job latar, balik seketika),
     lalu lanjutkan node lain. Hasilnya masuk otomatis sebagai pesan `HARNESS JOB SELESAI` saat
     giliran berakhir; jangan sibuk polling. Bila memang harus menunggu di tempat, pakai
     `harness_wait`.
   Worker yang menulis berkas paralel → pertimbangkan `isolation: "worktree"` (Agent tool) atau
   `cwd` terpisah per job.
5. **Verify.** Node `critic` → `oracle` (CRITIC) atau `observer` (bukti visual). Keputusan
   mahal/ambigu → **council** (lihat di bawah). `blocked` → kirim revisi ke worker yang sama
   (SendMessage bila masih ada, atau Agent baru dengan note critic), lalu critic ulang.
6. **Pressure.** Cek `harness_plan_status` antar gelombang:
   - `> 0.7` WASPADA — prioritaskan node kritikal, hindari riset ekspansif.
   - `> 0.9` DEGRADE — lewati critic LLM mahal; cukup cek deterministik (test/lint/gate).
   - `≥ 1.0` HALT — berhenti, laporkan hasil parsial.
7. **Report & communicate.** `harness_plan_report` (`outcome`), lalu `promoter` bila ada yang
   perlu dikomunikasikan (changelog, STATE/logbook, ringkasan PR). Laporkan ke user: apa yang
   done + bukti, apa yang failed/blocked, dan lokasi `.harness/report.md`.

## Brief untuk setiap subagent

Subagent hanya tahu apa yang ada di prompt. Selalu sertakan:
- `nodeId` miliknya dan perannya (khusus oracle: "peranmu: PLANNER" / "peranmu: CRITIC").
- Task + acceptance dari node, file/dok yang relevan, aturan project yang mengikat.
- Untuk critic: node yang dinilai dan bukti worker — **bukan** kesimpulanmu.
- Instruksi: "ikuti Harness Protocol: tandai node-mu running lalu done/failed/blocked dengan bukti."

## Job latar: aturan pakai

- Setelah `harness_dispatch`, **jangan** mengulang panggilan job yang sama dan jangan menunggu
  dengan loop `harness_jobs`; kerjakan node lain. Pengiriman hasil dijamin hook `Stop`.
- Satu job = satu agent + satu tugas. Job anak (`HARNESS_SUBAGENT=1`) tidak boleh membuka plan
  atau melepas job lagi — orchestrator yang menutup node.
- Job non-interaktif: izin yang seharusnya meminta persetujuan akan **ditolak**. Untuk worker
  yang menulis, pastikan `permissionMode` (`acceptEdits`) dan daftar tool agent sesuai.
- Sebelum menutup plan, pastikan tidak ada job `running`: `harness_jobs` harus bersih, atau
  job dibatalkan dengan `harness_job_cancel`.
- Biaya terkumpul per job (`costUsd`) — masukkan ke dalam laporan bila relevan.

## Kebijakan gagal

| `errorClass` | Tindakan |
|---|---|
| `transient` | ulangi dengan jeda (maks 2×) |
| `tool_misuse` | perbaiki brief/argumen, ulangi |
| `missing_info` | **re-plan** (explore/oracle) — jangan retry buta |
| `fatal` | hentikan, laporkan ke user |

## Council (konsensus multi-model)

Subagent tidak bisa memanggil subagent, jadi orchestrator yang menyebar:
1. Dalam satu pesan, jalankan 2–3 `agentic-harness:oracle` sebagai CRITIC dengan `model`
   berbeda (mis. `opus`, `sonnet`, `fable`) dan brief identik; **tanpa** `nodeId` (mereka tidak
   menandai node — cukup verdict + bukti).
2. Serahkan semua verdict ke `agentic-harness:council` dengan `nodeId` node critic; council
   memverifikasi silang dan menandai node.

## Catatan

- Plan disimpan di `<project>/.harness/` — tambahkan `.harness/` ke `.gitignore` project
  (tanyakan dulu bila repo punya aturan kepemilikan berkas).
- Satu plan aktif per project; `harness_plan_report` sebelum membuka plan baru.
- Jangan mengklaim selesai tanpa node `critic` yang `done` (atau degradasi pressure yang dicatat).
