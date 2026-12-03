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

## Pasang

```bash
claude plugin marketplace add ~/web/claude-agentic-harness
claude plugin install agentic-harness@agentic-harness-local
# lalu restart Claude Code (atau /reload-plugins)
```

Cek: `/agents` menampilkan 8 agent `agentic-harness:*`, `/mcp` menampilkan server `harness`.

## Pakai

Minta saja: *"pakai harness untuk …"* atau `/agentic-harness:harness <tugas>`.
Orchestrator membuka plan, mendelegasikan node ke agent, critic memverifikasi, promoter
mengomunikasikan. Pantau `.harness/plan.json`; hasil akhir di `.harness/report.md`.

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

## Uji cepat server

```bash
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' | node server/harness-mcp.mjs
```

## Lisensi

MIT — lihat [LICENSE](LICENSE).
