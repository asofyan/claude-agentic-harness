# claude-agentic-harness

Port **Claude Code** dari [pi-agentic-harness](https://github.com/asofyan/pi-agentic-harness):
loop eksplisit plan → execute → verify → communicate untuk pekerjaan yang didelegasikan ke
subagent (gaya Fryxell / data4sci).

| pi | Claude Code (plugin ini) |
|---|---|
| `extensions/index.ts` → 5 tool `harness_*` | `server/harness-mcp.mjs` — MCP server stdio tanpa dependensi (Node ≥ 18), tool yang sama |
| `agents/*.md` (di-seed ke `~/.pi/agent/agents/`) | `agents/*.md` — subagent `agentic-harness:<nama>` |
| loop di README | skill `/agentic-harness:harness` |
| `pi install` | plugin + marketplace lokal |

9 tool MCP, plus 1 hook: `harness_dispatch` / `harness_jobs` / `harness_job_result` /
`harness_job_cancel` / `harness_wait` menjalankan subagent sebagai **job latar**, dan hook
`Stop` (`hooks/hooks.json` → `server/harness-stop-hook.mjs`) mengirim hasilnya ke percakapan
saat giliran berakhir — padanan `pi.sendMessage({ triggerTurn: true })`.

## Pasang

```bash
# dari GitHub (publik)
claude plugin marketplace add asofyan/claude-agentic-harness
claude plugin install agentic-harness@agentic-harness-local

# atau dari folder lokal (untuk mengembangkan plugin ini)
claude plugin marketplace add ~/web/claude-agentic-harness
claude plugin install agentic-harness@agentic-harness-local

# lalu restart Claude Code (atau /reload-plugins)
```

Cek: `/agents` menampilkan 8 agent `agentic-harness:*`, `/mcp` menampilkan server `harness`.

Butuh `node` >= 18 di PATH (MCP server & runner tanpa dependensi), dan `claude` di PATH
untuk job latar (override: `HARNESS_CLAUDE_BIN`).

## Pakai

Minta saja: *"pakai harness untuk …"* atau `/agentic-harness:harness <tugas>`.
Orchestrator membuka plan, mendelegasikan node ke agent, critic memverifikasi, promoter
mengomunikasikan. Pantau `.harness/plan.json`; hasil akhir di `.harness/report.md`.

## Job latar — menunggu tanpa terkunci

Agent tool memblokir giliran sampai subagent selesai. `harness_dispatch` tidak:

```
harness_dispatch ─► harness-runner (detached, grup proses sendiri) ─► claude -p --output-format json
        │                                                                       │
        └── balik dalam ~10 ms, Claude lanjut kerja lain                       └── tulis <id>.result.json
                                                                                        │
Stop hook ─► job selesai ─► hookSpecificOutput.additionalContext ─► percakapan berlanjut
```

| Sifat | Nilai |
|---|---|
| Detach | `spawn(..., { detached: true })` + `unref()` — menutup Claude tidak membunuh job |
| Hasil | `<project>/.harness/jobs/<id>.result.json` — teks akhir, exit code, biaya, `session_id`, jumlah giliran |
| Bangun | hook `Stop` mengirim `additionalContext`; Claude melihat hasil lalu lanjut |
| Sekali kirim | klaim = rename atomik `result.json` → `reported.json` di dalam file lock |
| Aman dari loop | job anak (`HARNESS_SUBAGENT=1`) tidak pernah mengklaim hasil; `HARNESS_AUTOWAKE=0` mematikan kirim otomatis |
| Tunggu eksplisit | `harness_wait` (default 120 dtk, maks 600) bila hasil dibutuhkan di langkah berikutnya |
| Cek murah | `harness_jobs` (status + ekor log) · `harness_job_result <id>` · `harness_job_cancel <id>` |

Job dijalankan `claude -p --agent <nama> --agents <berkas> --permission-mode acceptEdits`
(semua bisa dioverride per task: `model`, `permissionMode`, `cwd`). Karena non-interaktif,
apa pun yang seharusnya meminta izin akan ditolak — beri agent yang butuh menulis izin lewat
`--permission-mode`/`disallowedTools` di definisi agent.

## Perbedaan dari versi pi

- Model dipetakan ke tier Claude: explorer → haiku; librarian/fixer/designer/observer → sonnet;
  oracle/council/promoter → opus.
- Batas tool lewat `disallowedTools` (explorer/librarian/observer/oracle/council read-only;
  hanya oracle yang boleh `harness_plan_open`).
- **Council**: subagent Claude Code tidak bisa memanggil subagent, jadi orchestrator menyebar
  2–3 oracle-critic dengan model berbeda secara paralel, lalu `council` mensintesis.
- `harness_plan_open` menolak menimpa plan yang belum selesai kecuali `reset: true`
  (di versi pi parameter `reset` tidak dipakai).
- `harness_node_status` mewajibkan `errorClass` untuk `failed`, memperingatkan bila deps belum
  done saat `running`; `harness_plan_status` menambah daftar `ready`; report menyertakan trace.
- Direktori project: `$HARNESS_PROJECT_DIR` → `$CLAUDE_PROJECT_DIR` → cwd.

## Struktur

```
claude-agentic-harness/
├── .claude-plugin/
│   ├── plugin.json          # manifest: MCP server + metadata
│   └── marketplace.json     # marketplace lokal (claude plugin marketplace add)
├── agents/*.md              # 8 definisi agent (Task tool & job latar)
├── hooks/hooks.json         # hook Stop → pengiriman hasil job
├── server/
│   ├── harness-mcp.mjs      # 10 tool MCP (plan + job latar)
│   ├── harness-core.mjs     # path, file lock, penyimpanan plan & job
│   ├── harness-runner.mjs   # runner detached: `claude -p`, tulis hasil
│   └── harness-stop-hook.mjs# klaim hasil → additionalContext
└── skills/harness/SKILL.md  # loop orkestrasi
```

## Uji cepat server

```bash
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' | node server/harness-mcp.mjs

# hook Stop: dengan job selesai yang belum dilaporkan, harus mencetak additionalContext
echo '{"hook_event_name":"Stop","cwd":"'"$PWD"'"}' | node server/harness-stop-hook.mjs
```

## Lisensi

MIT — lihat [LICENSE](LICENSE).
