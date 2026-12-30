# cpa-key-policy

Downstream **API key policy** plugin for [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI).

In plain words: you issue your own `cpa_…` keys to clients. Each key only sees the models you allow, can be rate-limited and budget-limited, and is routed to real CPA upstream providers (Codex, Claude, OpenAI-compat channels, etc.). CPA’s own `api-keys` can still exist for admin use — **do not put plugin-issued keys into `api-keys`**, or you bypass this plugin.

| | |
|---|---|
| **Repo** | [origin652/cpa-plugin-key-policy](https://github.com/origin652/cpa-plugin-key-policy) |
| **License** | MIT |
| **Install** | [CLIProxyAPI Plugins Store](https://github.com/router-for-me/CLIProxyAPI-Plugins-Store) or build from source |
| **中文说明** | [README.zh-CN.md](./README.zh-CN.md) |

---

## What it does (human version)

1. **Issue keys** — create many downstream keys; each has an allow-list of models (or shared aliases).
2. **Route** — client calls with alias name `fast`; plugin rewrites to e.g. `codex` + `gpt-5.6-luna`.
3. **Limit** — per-key RPM and in-flight concurrency, optional UTC-day / latest-7-UTC-days USD caps, plus exact auth-ID concurrency limits.
4. **Isolate credentials (tiers / groups)** — pin a request to Codex free/team/… or to a **custom classify group** so it never lands on the wrong auth file.
5. **Multi-target aliases** — one alias can point at several backends (priority or round-robin).
6. **Session affinity** — prefer a previous auth, but fail over only inside the allowed account pool.
7. **Web UI + self-service lookup** — plugin keys inspect their own usage and anonymously inspect authorized Codex account quota; an explicitly imported CPA-native key can inspect every plugin-derived key's usage only.

---

## Concepts

### Downstream key

A plugin-owned secret (`cpa_…`). Authenticated only by this plugin. Holds:

- allowed **models** and/or **aliases**
- RPM
- process-local maximum concurrent model executions
- optional session affinity
- optional UTC-day / latest-seven-UTC-calendar-day dollar limits
- optional `allow_models_endpoint` (see below)
- optional `allow_quota_refresh` for a rate-limited, single-account quota GET from the public lookup page

### Alias (global mapping table)

A reusable name like `fast` that expands to one or more **targets**:

| Field | Meaning |
|--------|---------|
| `provider` | CPA provider id (`codex`, `claude`, or an openai-compatibility **name** such as `cerebras`) |
| `target_model` | Real upstream model id |
| `group` | Optional credential filter (see [Credential groups](#credential-groups-tiers--classify)) |
| `dispatch` | `priority` (always first usable target) or `round-robin` |
| billing | `tokens` (per-million prices) or `per_call` (fixed USD), then one positive `billing_multiplier` (default `1`) |

Keys can **reference** aliases instead of duplicating targets. Multi-target aliases expand to several rules with the same alias name; auth and routing share one pick per request so the `group` filter matches the chosen target.

Each billing alias has a positive multiplier. A key may override it for that alias; the key value replaces the global value rather than stacking with it. The multiplier is applied once when the request settles, so token/call counters are unchanged and historical usage is never recalculated.

### Credential groups (tiers + classify)

Two sources of “which auth file may serve this request”:

| Kind | How it appears in the picker | Stored in mapping as |
|------|------------------------------|----------------------|
| **Built-in tier** (Codex `plan_type`, Antigravity `tier`) | e.g. Free tier / Team | bare name: `free`, `team`, `supported` |
| **Custom classify rule** | e.g. **Custom · vip** | prefixed: `classify:vip` |

**Runtime rule:** for keys without `account_binding`, a mapping group restricts the scheduler to that credential group. For explicitly bound keys, `account_binding.allow` is the complete account boundary and all built-in/custom groups are ignored. No legal candidate → hard failure, never silently fall back outside the allowed pool.

**Scheduling:** constraints are applied first. The plugin then keeps the highest available `Priority` tier and selects within that intersection:

- Weight is read from the CPA credential candidate's `Weight`, `Attributes.weight`, or `Metadata.weight` field.
- Missing or invalid weight defaults to `1`; non-positive weight stops new requests; values are capped at `1000000`.
- RR/WRR rotation state is scoped by downstream key + provider + effective group + Priority and is shared across compatible requested models. Explicitly bound keys use an empty effective group, so tier labels do not split their pool. Session-affinity state remains model-specific. Keys with different bindings do not share a cursor.
- Lower-priority credentials participate only when every higher-priority credential is unavailable or has non-positive weight.
- When CPA omits frontend-auth metadata, the plugin recovers the unique group for unbound keys from the Header key, `requested_model`, and final provider/model. Explicitly bound keys still validate the alias/provider/model route but do not recover or enforce a group. Missing route information fails; it never falls back to the full pool.
- `global_weighted_round_robin: true` preserves the group-ignoring behavior for unbound keys. Explicit bindings ignore group regardless of this switch and can never be bypassed.

### Fail-closed account binding

Each key may define `account_binding.allow`, a case-sensitive list of Go `path.Match` globs over CPA auth candidate IDs. A present empty list means “allow no accounts”; it is not the same as omitting the binding.

```yaml
account_binding:
  allow: ["codex-team-*.json", "openai-compatibility:corp:*"]
  strategy: weighted-round-robin # weighted-round-robin | round-robin | fill-first | quota-fill-first
```

For explicitly bound keys, the scheduler validates the alias/provider/model route, intersects the host candidates with `account_binding.allow`, provider/status, positive weight, concurrency, and highest available Priority, then ignores tier/custom group labels. Targets differing only by group collapse to one effective route. An empty intersection returns `auth_not_bound`; it never returns `Handled:false` or delegates to CPA's global pool. Account-bound requests must present the configured key in a Header. Query-only and conflicting protected credentials are terminated before upstream execution.

CPA-native keys are untouched unless explicitly imported as `native: true`. Importing stores the ordinary key hash plus CPA's irreversible `caller_scope`, never another plaintext copy; the secret is not echoed by the API. Native keys keep host authentication and model routing, but an imported binding is enforced by this scheduler. Host session affinity remains available only to native keys that are not taken over by a binding; plugin-handled RR/WRR does not automatically inherit it.

### Concurrency limits and session affinity

- `max_concurrent_requests` caps one controlled key's in-flight model executions; `0` is unlimited.
- `auth_concurrency_limits` maps exact CPA auth candidate IDs to global controlled concurrency across plugin-managed keys and models.
- Ordinary HTTP and SSE executions hold slots until completion, failure, rejection, or cancellation. Saturation returns `429`; there is no queue.
- Session affinity is opt-in. It prefers the last successfully admitted auth for the host's canonical/derived session identity.
- If that auth is full, cooling, unavailable, or no longer allowed, selection falls back through the configured WRR/RR/fill-first policy **inside the same allowed pool**. It never delegates to the host's global pool.
- Slots and affinity are process-local memory. Lowering a limit during hot reconfigure gates new work but does not evict active work.
- Image/video `per_call` compensation is charged once after concurrency admission. A later upstream failure still cannot be refunded.

### Usage windows, migration, and admin reset

- “Today” is the current **UTC calendar day**. The seven-day value is today plus the previous six UTC dates; it is not an independently anchored 168-hour cycle. At UTC midnight only the oldest day rolls out, so the seven-day total contains today's total.
- `daily_limit_usd` and `weekly_limit_usd` use the same ledger values shown by the management UI and public Lookup page. Admission remains post-paid: concurrent requests can finish slightly over a configured dollar limit.
- Upgrading from v0.8.x creates a non-overwriting `cpa-key-policy-state.json.pre-usage-v2.<timestamp>.bak`, migrates only usage provably belonging to the current UTC day, and marks seven-day history incomplete until six more UTC day boundaries have accumulated. The old independent weekly aggregate remains only in the backup.
- The management Key list has separate **Reset RPM** and **Reset usage** actions. Reset usage clears one derived key's active amount, token, request, and alias counters while preserving its limits, RPM state, bindings, concurrency, affinity, and upstream account quota. In-flight requests that finish afterward are counted normally. Native CPA keys cannot use this reset.
- Usage reset is persisted before success is returned. Do not downgrade an active v2 state file in place: stop writers and restore the matching pre-migration backup when rolling back to an older plugin; usage recorded after upgrade cannot be losslessly converted back.

### Codex quota-aware Fill First and cycle maintenance

Key Policy v0.11.2 prefers CPA's v8 native management API for credential/model discovery and the loopback quota bridge. Older CPA hosts use v0 only when the v8 probe returns 404. Plugin-owned routes, public Lookup URLs and existing state do not change.

- `quota-fill-first` still applies binding, provider, status, Priority, positive weight, and auth concurrency first. For explicitly bound keys, group does not narrow that pool. It reads quota only inside the final legal pool.
- Ready accounts are ordered by the earliest weekly/monthly long-window reset. The optional five-hour window is availability-only. A Ready affinity binding is not moved merely because another account resets earlier.
- If quota evidence is unknown, selection falls back to stable Fill First inside the legal pool. Explicit exhaustion is not cleared by TTL expiry or a local reset timer; newer positive evidence is required.
- `quota_check_interval` and `quota_cache_ttl` are independent and default to `30m`. Passive signals from normal traffic are primary; background GETs only fill missing, stale, reset-crossed, or verification state.
- Automatic activation defaults off. `managed-pools` limits activation to quota-aware bindings; `all-codex` also covers valid idle/native-used Codex OAuth auths without expanding any key's business pool.
- Activation uses strict lazy-window baselines, a tiny non-stored response request, and a verification GET. The model is configurable through `quota_activation_model` and defaults to `gpt-5.6-luna`. It shares controlled auth concurrency but never charges a user key's RPM or ledger. Unmanaged native traffic is still outside plugin concurrency accounting.
- Runtime quota/activation state is stored at `<state_file>.quota-runtime.json`; persist the whole state directory in Docker.
- Activation distinguishes HTTP status from the JSON/SSE generation result. A 200 containing `response.failed` displays its safe error code rather than hiding behind `http_200`; completed or partially generated requests are not automatically replayed.
- Each activation sequence allows **5 total attempts, including the initial request**. An unknown HTTP 200 without completion/output/token evidence needs two new quota GETs, at least one check interval apart, showing zero usage and a reset that keeps moving by a full window before a recovery attempt. Every recovery needs fresh evidence; restarts or moving reset timestamps do not clear the budget. After `attempts_exhausted`, quota checks continue without further activation POSTs. The cap is fixed and reported by `/quota-status` as `quota_activation_max_attempts`, not an editable setting.
- Pending activation `next_check_at` follows the actual auth maintenance deadline. Upgrade without deleting either state file; the first observation of an old ambiguous 200 only establishes recovery evidence and does not immediately resend it.
- A bound derived key's Lookup page shows only Codex accounts in the intersection of the current host roster, its non-empty `account_binding.allow`, and a statically provable Codex provider/model route. Group/tier is display-only for bound keys. Accounts use per-key opaque labels; email, auth ID/index, filename, account ID, proxy, token, and raw errors are never returned. Other providers are reported as unsupported.
- `allow_quota_refresh` defaults to `false`. When enabled, each account card may issue one explicit quota GET. Manual queries are serialized, enforce per-key and per-auth 60-second cooldowns, honor longer upstream `Retry-After`, retain old evidence on failure, and never trigger activation or user billing.
- Auth files with an account-level `proxy_url` remain normal business-scheduling candidates. For proactive quota GETs, manual refresh, and lazy-window maintenance, the management UI can opt into a loopback CPA management bridge. The bridge is off by default, accepts only a literal `127.0.0.1`/`[::1]` management origin, keeps the management key write-only, and sends the validated account proxy explicitly through CPA `/v0/management/api-call`; invalid or failed proxy paths never fall back to the plugin's ordinary host callback.
- “Allow window activation through the management API” is a separate switch and defaults off. With only the bridge enabled, proxy auths may refresh quota but cannot send an activation POST. Proxy activation additionally requires the existing global activation switch and every existing lazy-window, concurrency, retry, and five-attempt guard. Auths without an account proxy keep the original callback path and are unaffected by this new switch.

**Operational boundary:** this is a plugin-only control. Keep the plugin enabled and healthy, and do not use CPA Home mode for account-bound traffic because Home selects before the ordinary plugin scheduler. If the plugin is unloaded/fused, a key that still exists in CPA `api-keys` is again governed only by CPA's global pool. For the strongest fail-closed behavior under plugin removal, use plugin-issued keys and never duplicate them in CPA `api-keys`.

**Custom classification** (Web UI → Mapping → Credential Classification):

- Match auth-file fields (`filename`, `provider`, `plan_type`, `tier`, …) with a regex.
- Assign a **group name** you choose (stored bare on the rule).
- Catalog and mappings use `classify:<name>` so it never collides with built-in `free` / `team`.
- One file can match **multiple** custom groups (shown under each).
- If no custom rule matches → built-in tier (for Codex/Antigravity) or flat (no group) for other auth-file providers.
- OpenAI-compat / API-key channels stay **flat** (no groups).

Configure classify rules in the UI, or via management API (`/classify-rules`, `/classify-preview`, `/catalog`). You do not need to hand-edit state JSON for normal use.

### OpenAI-compatibility providers

Channels under CPA `openai-compatibility` (e.g. a named proxy) use the **channel name** as `provider`. The plugin maps it to CPA’s internal key `openai-compatible-<name>` when routing. Models must be listed on that channel in CPA config, or the host reports no auth for that model.

---

## Capabilities (plugin hooks)

| Hook | Role |
|------|------|
| Frontend auth | Know plugin keys; enforce alias allow-list, RPM, budget; stamp route metadata (and group only for unbound keys) |
| Model router | Alias → provider + target model |
| Request interceptor | Validate controlled identity and atomically acquire the key concurrency slot |
| Request lifecycle | Final auth admission and idempotent release for HTTP/SSE success, failure, rejection, or cancellation |
| Scheduler | Enforce binding or unbound group constraints, then apply capacity, affinity, and WRR/RR/fill-first within the highest Priority tier |
| Response interceptor | Non-stream JSON: rewrite top-level `model` back to the alias |
| Usage | Token / per-call billing into the state file |
| Management API + embedded Web UI | Keys, aliases, classify rules, status |

---

## Build

Linux `.so` needs cgo and a matching toolchain:

```bash
make test
make build-linux          # builds web UI, then linux amd64/arm64 .so
# or
make web-build
GOOS=linux GOARCH=amd64 CGO_ENABLED=1 go build -buildvcs=false -tags cshared \
  -buildmode=c-shared -o dist/cpa-key-policy_linux_amd64.so ./cmd/cpa-key-policy
```

On Windows, build the `.so` via WSL/Linux. `go test ./...` uses a non-cgo stub so unit tests run without a shared-library toolchain.

Copy the `.so` into CPA `plugins.dir` and enable the plugin in config.

---

## Config

Minimal shape (see also [`config.example.yaml`](./config.example.yaml)):

```yaml
plugins:
  enabled: true
  dir: "plugins"
  configs:
    cpa-key-policy:
      enabled: true
      priority: 10
      state_file: "cpa-key-policy-state.json"
      global_weighted_round_robin: true
      session_affinity_idle_ttl_seconds: 3600
      session_affinity_max_entries: 10000
      auth_concurrency_limits:
        "codex-team-a.json": 4
      quota_check_interval: "30m"
      quota_cache_ttl: "30m"
      quota_activation_enabled: false
      quota_activation_scope: "managed-pools" # or all-codex
```

Notes:

- If `state_file` exists, it is the source of truth for keys / aliases / classify rules / usage.
- `global_weighted_round_robin: true` ignores the selected alias target group for unbound plugin keys. Explicitly bound keys ignore group regardless of this switch, while `account_binding.allow` remains fully restrictive. The default is `false`.
- `quota_activation_enabled` defaults to `false`. Select `all-codex` explicitly in the UI only when host-wide Codex cycle maintenance is intended.
- Prefer creating keys and aliases in the **Web UI** or Management API; seed YAML `keys` is mainly for first boot.
- Never commit real key hashes, management secrets, or live host URLs into public docs.

---

## Web Management UI

Embedded in the plugin. After load, open:

```text
http://<your-cpa-host>:<api-port>/v0/resource/plugins/cpa-key-policy/index.html
```

Login with CPA **management** secret (`remote-management.secret-key` / management password). The secret stays in memory only (not `localStorage`); refresh → re-login.

Key holders can open the read-only self-service page without a management secret:

```text
http://<your-cpa-host>:<api-port>/v0/resource/plugins/cpa-key-policy/lookup
```

It submits the current secret only as `Authorization: Bearer <key>` and shows plugin-priced UTC-today / latest-seven-UTC-calendar-day usage, call/token summaries, and current key concurrency. A bound plugin-derived key also sees anonymous cached Codex quota for the roster/binding/static-route intersection. Ordinary page refresh remains cache-only; an administrator must separately enable `allow_quota_refresh` before the holder can refresh one account's quota. An enabled CPA-native key explicitly imported into key-policy sees every plugin-derived key's usage but never receives upstream account quota or refresh rights. Unimported host keys remain unknown. URL keys, auth IDs, and arbitrary `key_id` lookups are rejected.

UI areas:

| Tab / page | Use for |
|------------|---------|
| Keys | Create / edit / rotate / delete keys; bind models or aliases; RPM & budgets |
| Mapping → Aliases | Global multi-target aliases, dispatch, pricing |
| Mapping → Classification | Custom credential groups + match preview |
| Model picker | Catalog of providers; tier / **Custom · …** subgroups |

Dev UI without rebuilding the `.so`:

```bash
cd web
npm install
VITE_CPA_BASE=http://127.0.0.1:8317 npm run dev
```

---

## Management API (summary)

Exact paths (no path templates). Auth: CPA management bearer token.

**Keys**

- `GET/POST/PATCH/DELETE …/keys` (`id` in query or body for mutate)
- `POST …/keys/rotate?id=…`
- `POST …/keys/reset-rpm?id=…`
- `GET …/keys/usage?id=…`
- `GET …/status`
- `GET/PATCH …/settings` (global WRR, auth concurrency, affinity TTL/capacity)

**Aliases**

- `GET/POST/DELETE …/aliases`

**Classify**

- `GET/POST/DELETE …/classify-rules`
- `POST …/classify-rules/reorder`
- `POST …/classify-preview` — group → credential ids (UI preview; bare group names)
- `POST …/catalog` — body: auth-file credentials + models; response: picker `entries` with `classify:` groups

Create key (plain key returned **once**):

```bash
curl -X POST "$CPA/v0/management/plugins/cpa-key-policy/keys" \
  -H "Authorization: Bearer $MANAGEMENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "id": "team-a",
    "name": "Team A",
    "rpm": 60,
    "max_concurrent_requests": 4,
    "session_affinity": true,
    "allow_quota_refresh": false,
    "account_binding": {
      "allow": ["codex-team-*.json"],
      "strategy": "weighted-round-robin"
    },
    "models": [
      {"alias":"fast","provider":"codex","target_model":"gpt-5.6-luna","group":"free"}
    ]
  }'
```

Import an existing CPA-native key for binding (the key must still exist in CPA `api-keys`; the response does not echo it):

```bash
curl -X POST "$CPA/v0/management/plugins/cpa-key-policy/keys" \
  -H "Authorization: Bearer $MANAGEMENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "id": "native-team-a",
    "native": true,
    "key": "existing-cpa-api-key",
    "account_binding": {
      "allow": ["openai-compatibility:corp:*"],
      "strategy": "round-robin"
    }
  }'
```

Create a multi-target alias:

```bash
curl -X POST "$CPA/v0/management/plugins/cpa-key-policy/aliases" \
  -H "Authorization: Bearer $MANAGEMENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "alias": "cheap-chat",
    "dispatch": "priority",
    "billing_mode": "tokens",
    "billing_multiplier": 1.5,
    "targets": [
      {"provider":"cerebras","target_model":"gpt-oss-120b"},
      {"provider":"codex","target_model":"gpt-5.6-luna","group":"free"}
    ]
  }'
```

---

## Client request behavior

| Case | Result |
|------|--------|
| Known key + allowed alias | Auth OK → route → optional group filter → upstream |
| Known key + unknown model | Auth rejected |
| RPM / budget exceeded | Rejected |
| Group set, no matching auth file | `auth_not_found` / unavailable (no cross-tier leak) |
| Account binding has no eligible host candidate | `auth_not_bound` / unavailable; no global fallback |
| Bound key supplied only in query, or conflicting Header credentials | Rejected before upstream execution |
| Unknown key | Plugin declines; CPA may try native `api-keys` |
| Non-stream chat response | Top-level `model` rewritten to alias |
| Stream | Body not rewritten (v1) |

### `/v1/models` on CPA main port

Per-key `allow_models_endpoint`: **binary** — deny (401) or full global list. CPA cannot filter that list per plugin key on the main port.


---

## Setup checklist

1. Build / install the `.so` into CPA `plugins.dir`.
2. Enable `plugins` + `cpa-key-policy` in CPA config; set `state_file`.
3. Open the Web UI with the management secret.
4. (Optional) Define **classify rules** if you need custom credential buckets.
5. Create **aliases** (multi-target / pricing) and/or pick models per key (with tier or Custom group).
6. Create keys, optionally configure account-binding globs, save the one-time `plain_key`, and hand it to clients.
7. Client: OpenAI-compatible base URL = CPA; `Authorization: Bearer cpa_…`; `model` = alias name.
8. Ensure openai-compat channels list the models you map; empty model lists → host “no auth” errors.

---

## Tests

```bash
go test ./...
cd web && npm test && npm run build
```
