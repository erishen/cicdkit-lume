# cicdkit-lume

**English** | [中文](README.zh.md)

**Replaces [cicdkit](https://github.com/erishen/cicdkit) with a Lume control plane and a thin runner.**

The old cicdkit was a 13k-line Go service — web UI, scheduling, build/deploy execution, LLM and
knowledge base all in one process, one 232 MB image. It is now split in two:

| Component | Responsibility | Shape |
| --- | --- | --- |
| **Control plane** (the `.lume` code here) | Static site + SPA fallback + every JSON API, project/run/deploy state (SQLite), release approval gates, LLM diagnosis and knowledge base, probes, and **translation of project config into argv execution plans** | One Lume process (DSL, no background threads) |
| **runner** (`runner/`) | Executes exactly the argv it is handed — `docker` / `kubectl` / `helm` / `ssh` / `scp` — streaming output by byte offset into log files | One Go binary, intranet HTTP, no business logic |

The cicdkit process and image can be retired entirely: the control plane proxies no upstream, and
every `/api/*` endpoint is implemented locally.

## Why split it

`TODO.md` P14 settled it: the Lume DSL will never merge `spawn` / `proc` — the DSL cannot reach a
child process. So "who actually runs `docker build`" has to be answered outside the DSL. Of the three
candidate shapes (A: stuff a process runner into the DSL; B: control plane + thin executor; C: demote
cicdkit into a runner) we picked **B**: all decisions stay in the control plane, the executor is
stateless execution plus log persistence. The boundary is clear and either half can be replaced on
its own.

## Tech stack

| Component | Role |
| --- | --- |
| **lume** (framework binary) | HTTP server: `server{}` + routes + SPA fallback + streaming of large static files |
| **lume-core** | Language core + `lib/*.lume`; `src/guard.lume` imports `approval.lume` for the release gate |
| **SQLite** (built into lume) | Projects / runs / deployments / knowledge base / config, one file `store.db` |
| **React 18 + TypeScript** | Console SPA, bundled by esbuild into `www/app.js`, served straight from the docroot |
| **Go** (`runner/`) | Executor, `CGO_ENABLED=0` static build, single binary |

## Layout

```
cicdkit_lume.lume        Lume entry: server{} + Lume routes (native, no proxying)
src/store.lume           SQLite storage: projects/runs/deployments/KB/config + one-shot legacy import
src/redact.lume          Redaction: mask on config read-back + mask_log() on log egress
src/validate.lume        Project config validation (same rules as cicdkit)
src/exec.lume            argv plan builder (build / push / deploy / ssh) + runner client
src/jobs.lume            Run lifecycle: start, sync, cancel, log tail, deployment bookkeeping
src/app_api.lume         All API implementations (projects CRUD/actions/runs/deploys/KB/LLM/diagnosis/fs)
src/guard.lume           Approval gate for releases and write operations
src/web/                 React console (api.ts + app.tsx)
runner/                  Go executor (main.go + go.mod + Dockerfile)
www/                     docroot: index.html + app.css + built app.js
scripts/                 Self-test and ops scripts (see below)
vendor/lume-core/lib/    Shared lume-core modules (committed, with a version stamp)
```

## Quick start

Prerequisites: Node 18+, the Docker CLI, and a local `lume` binary (`make vendor` provisions it).

```bash
make vendor     # sync the lume binary + lume-core/lib
make runner     # in a second terminal: build and start the runner (127.0.0.1:8899)
make dev        # bundle the console + start the control plane → http://127.0.0.1:8096
```

Run the runner **on the host** (`make runner`): `docker.sock`, `kubectl` and `~/.ssh` are already
there, and you avoid the "container path ≠ host path" trap where `docker build` cannot find its
context.

Build / check individually:

```bash
make check      # lume --check over the entry point and every module
make ui         # esbuild bundle → www/app.js
make test       # self-test: store 77 + exec 75 + generate 26 + a2a 47 + agent 15 + deploy-port 11 + gate 108 + runner go test (temporary instances, never touches real data)
make plan       # dry-run the argv plan against a real project (see what it will run before migrating)
make smoke      # read-only smoke test against a running service
```

## Migrating legacy data

After `store.init()` the control plane calls `store.import_legacy()`: **only when the database has no
projects yet**, it imports once from `$LUME_DATA/store.json` + `$LUME_DATA/kb.json` (or the path in
`CICD_LEGACY_STORE`). Measured against real history (3.3 MB):

```
legacy import: {"imported":true,"projects":6,"runs":200,"deployments":169,"kb":0}
```

Afterwards the `data/` directory of cicdkit is only archival. Two things every real project has to
handle explicitly:

- One of the migrated projects deploys through kubectl at the top level and used to rely on `CICD_DEFAULT_KUBECONFIG`
  inside the cicdkit container. The control plane **requires a resolvable kubeconfig** (order:
  `deploy.kubeconfig` → `KUBECONFIG` → `CICD_DEFAULT_KUBECONFIG`); if all three are empty it says
  "kubeconfig missing" instead of failing halfway.
- SSH key paths come from the old config (`/app/data/ssh_*_key`) and have to be rewritten to the real
  mount paths of the new deployment shape.

## Environment variables

### Control plane

| Variable | Default | Meaning |
| --- | --- | --- |
| `LUME_DATA` | `./.data` | Data directory: `store.db` + `logs/` + `logs-archive/` (archived run logs) |
| `RUNNER_BASE` | `http://127.0.0.1:8899` | runner address |
| `RUNNER_AUTH` | empty | runner token; **required** in compose (`make docker` generates `.data/runner.token`). It must **not** be called `RUNNER_TOKEN` (Lume's `env()` masks names containing TOKEN) |
| `RUNNER_AUTH_FILE` | empty | read the token from a file; takes precedence over `RUNNER_AUTH` |
| `CICD_WORK_DIR` | `$PWD` | working directory for runs (also the base for `build.context`). The runner only accepts absolute paths; falls back to the process `$PWD` |
| `CICD_FS_ROOTS` | empty | allowed roots for directory browsing (colon-separated); anything outside is 403 |
| `CICD_DEFAULT_KUBECONFIG` | empty | fallback kubeconfig for kubectl/helm deploys |
| `CICD_SSH_*` | empty | fallback for any SSH deploy field a target leaves blank; the suffix names the field: `USER` / `PORT` / `KEY_PATH` / `CONTAINER` / `CONTAINER_PORT` / `PROBE_PORT` / `RUN_ARGS` / `COMMAND` |
| `CICD_DEPLOY_APPROVAL` | `off` | `off` / `approve` (needs `human_admin`) / `execute` (needs `agent_operator`) |
| `CICD_LEGACY_STORE` | empty | import from this store.json instead |
| `CICD_RUN_KEEP` | `300` | run history retained; older ones are **archived** (not deleted) and can come back via `make restore ID=...` |
| `CICD_ARCHIVE_KEEP` | `1000` | archived runs retained; the oldest archive plus its log is removed on each trim after archiving |
| `CICD_ACCOUNTS_ENFORCE` | `1` in compose | enable identity binding: the role comes from the `accounts.json` entry matching the Basic Auth user; a missing account table or an unregistered user is rejected |
| `CICD_ACCOUNTS_FILE` | `data/accounts.json` | account table path; compose mounts it at `/auth/accounts.json`, `make auth` generates it on first run |
| `CICD_ACCESS_RESOURCES_FILE` | `data/access-resources.json` | resource/action allow-list; compose mounts it at `/auth/resources.json`, `make auth` generates it on first run |
| `CICD_AUDIT_KEEP` | `5000` | authorization audit entries retained, minimum 100; oldest dropped on every write |
| `CICD_ENV_AUDIT_KEEP` | `5000` | cloud-environment action audit entries retained; `submitted` records are never trimmed |
| `CICD_A2A_TASK_KEEP` | `1000` | A2A tasks retained, minimum 10; only terminal tasks are trimmed, queued ones stay |
| `CICD_RELEASE_KEEP` | `200` | release chains retained, minimum 10; only `success` / `failed` / `canceled` are trimmed, queued/running chains stay |
| `CICD_ROLE_MAP` | empty | legacy password binding: `human_admin=pass;agent_operator=pass`; inactive while identity binding is on |
| `CICD_HOOK_KEY` | empty | webhook shared secret; when empty `POST /api/webhook/:id` always returns 503 (off by default) |
| `CICDKIT_PEER_SHARED` | empty | peer-surface shared secret (same naming as upstream `CICDKIT_PEER_*`, so old nodes interoperate). Empty and no ROOT means the whole surface is fail-closed |
| `CICDKIT_PEER_ROOT` | empty | root for derived keys: `peer_key(node)=HMAC-SHA256(ROOT,"peer:"+node)`; **takes precedence over** SHARED |
| `CICDKIT_PEER_REGISTRY` | `<LUME_DATA>/peers-identity.json` | allowed node list `{"peers":[...]}`; when the file is missing it falls back to `CICDKIT_PEER_PEERS` |
| `CICDKIT_PEER_PEERS` | empty | comma-separated node names as a registry fallback (for the first deploy before a registry exists) |
| `CICDKIT_PEER_NAME` | `cicdkit-lume` | this node's name (used for outbound signing; inbound lookups resolve the key by this name) |
| `CICDKIT_PEER_SKEW` | `120` | time window in seconds; outside it is 401 |
| `CICDKIT_A2A_PUBLIC_URL` | empty | address advertised in the Agent Card. **Lume cannot read request headers (so not Host)**; without it the URL is stitched from `http://127.0.0.1:<LUME_PORT>` |
| `LUME_BIND` / `LUME_PORT` | `127.0.0.1` / `8096` | listen address |
| `CICDKIT_BASIC_USER` / `CICDKIT_BASIC_PASS` | `cicd` / empty | Basic Auth user and password (in `.env`; `make auth` reads them and writes the derived files). It protects both `/api/*` and `/metrics/cicdkit`, so Prometheus must be configured with `basic_auth` (already configured on the monitoring side) |
| `CICDKIT_APPROVER_USER` / `CICDKIT_APPROVER_PASS` | empty | optional separate final-approval Basic Auth account; when set, `make auth` writes it into `htpasswd` and `accounts.json` (`human_admin`). Production releases require approver ≠ initiator, so single-account deployments need this account to move forward |
| `CICD_DEFAULT_ROLE` | `agent_operator` | default business role in the top bar; `human_admin` gives a single `cicd` account scaffold/config rights on first open. It only sets the default — the user can still switch |

### runner

| Variable | Default | Meaning |
| --- | --- | --- |
| `RUNNER_BIND` | `127.0.0.1:8899` | listen address (`0.0.0.0:8899` inside the container) |
| `RUNNER_LOG_DIR` | `./logs` | log directory, **must be the same directory as the control plane's `LUME_DATA/logs`** |
| `RUNNER_AUTH` / `RUNNER_AUTH_FILE` | empty | token; every endpoint (including `/healthz`) requires `X-Runner-Token` |
| `RUNNER_ALLOW` | `docker,kubectl,ssh,helm,git,scp,sudo` | argv[0] allow-list |
| `RUNNER_MAX_JOBS` | `4` | max concurrent jobs |
| `RUNNER_LOG_MAX_BYTES` | `16769024` (16 MiB − 8 KiB) | cap on a single job log. At the cap the runner stops writing and appends `[log capped at ...]`; the build is **not** failed |

## Execution model

1. The console triggers an action → the control plane turns the project config into an argv plan
   (`src/exec.lume`).
2. The plan is `POST`ed to the runner as a whole (`{name, steps[], timeout_s, work_dir}`); the runner
   executes each step and appends its stdout/stderr to `<RUNNER_LOG_DIR>/<job_id>.log`.
3. Every 1.5 s the console polls `GET /api/runs/:id/log?from=<byte offset>` for incremental log bytes;
   the same request piggybacks a runner `GET /jobs/:id` status sync (done→success, failed→failed,
   canceled→canceled).
4. Only after success does the control plane write `deployments` and the project's `last_deploy`.

**There are no background threads**: the Lume DSL cannot host a resident scheduler, so "sync" is
driven by the console's polling. The price is that state does not advance while nobody is watching;
what you get is a control plane with no state machine at all, which restarts by just reading the
database. If the runner restarts and loses a job, the control plane marks that run `interrupted` —
never failed.

### Deliberate differences from cicdkit's execution side

- `local-k3s` import is now `docker save -o <tar>` → `k3s ctr images import <tar>` → `rm -f <tar>`:
  the runner does not interpret a shell and cannot handle pipes, so the `-` argument became a tar path.
- helm `--set` order: `helm_values` first, image key last (the old implementation did the opposite,
  so a custom value could override the image key).
- `tag_strategy=git-sha` is dropped in favor of a uniform timestamp tag (no git argument injection
  surface on the runner side).
- SSH transport is four steps `save → scp → rm → ssh + load` instead of the old streaming pipe plus
  remote disk preflight.

## API

All same-origin; the browser needs no token:

| Endpoint | Meaning |
| --- | --- |
| `GET /api/version` | control plane version |
| `GET /metrics/cicdkit` (alias `/api/metrics`) | Prometheus text metrics; `/metrics` is taken by the lume framework, so point scrapes here |
| `GET /api/health` | this process's health + `runner_ok` (a dead runner must not take down the container probe) |
| `GET /api/meta` | approval gate policy (mode, approval chain, role table) |
| `GET /api/overview` | first-screen aggregate: counts, running/failed, recent records, `connected` |
| `GET /api/projects` | project list (`?q=&limit=&offset=`) |
| `POST /api/projects` | create a project (needs `?role=human_admin`) |
| `POST /api/projects/scan` | scan candidate directories (those with a Dockerfile or deploy/k8s/chart/) |
| `GET/PUT /api/projects/:id` | detail / save (PUT needs `?role=human_admin`; masked fields are not written back) |
| `DELETE /api/projects/:id` | delete a project (needs `?role=human_admin`) |
| `GET/POST /api/projects/:id/generate` | fill in `Dockerfile` / k8s manifests; GET only proposes, POST with `?apply=1` writes (needs `?role=human_admin`) |
| `GET /api/projects/:id/visits` | online visitor stats: the default domain comes from the target `note` "公网域名 …", the PIN from `*_VISIT_PIN=` on the project or target; a project may also declare `visits` (url/path/auth/format) for a legacy site's non-standard API. Unconfigured → `configured:false`; site down → `online:false`. The console "visitors" page aggregates every configured site (total/today/UV/last 7 days/recent visitors) and needs `human_admin` |
| `POST /api/projects/:id/:action` | `build` / `pipeline` / `validate` / `probe` (`validate` / `probe` also accept GET) |
| `POST /api/webhook/:id` | external CI triggers a pipeline; body `secret` is checked against `CICD_HOOK_KEY` (`?secret=` kept for old callers), not subject to role gates |
| `POST /api/agent/query` | Agent/Text2SQL: natural language → restricted single-table SELECT over `agent_projects` / `agent_runs` / `agent_deployments` only, `LIMIT ≤ 100` enforced, never writes; returns SQL, a table and a one-sentence AI summary (any valid role; max 5 per minute) |
| `GET /api/projects/:id/deploy-versions` | release versions (deduplicated per target, newest first) for the rollback dropdown |
| `POST /api/projects/:id/rollback` | rollback: no body = previous version; with `image_ref` = a specific historical version (only images this project released); production SSH targets still require `port`. Gated, `trigger=rollback` |
| `POST /api/projects/:id/deploy` | **release**, behind the approval gate; body may carry `target` / `method` / `port` / `image_ref` (production SSH targets must carry `port`). `transfer=false` means the image is already on the host: skip `save`/`scp` and only recreate the container (the script refuses and keeps the old container when the image is missing); omit it to follow the configured `ssh_transfer` |
| `GET /api/projects/:id/release-plan` | full release plan: build + local / test / prod slots, with `missing` and a warning for environments that are not configured |
| `GET /api/projects/:id/releases` | release chains of a project (`?limit=`, default 20) |
| `POST /api/projects/:id/release` | start a release chain; body may carry `auto` (default `true`), `image_ref` (skip the build), `ports`, `confirm_prod` (required when the first stage is production) |
| `GET /api/releases/:id` | chain state; with `auto=true` this call also syncs the running stage and starts the next non-production one |
| `POST /api/releases/:id/advance` | advance to the next stage; a production target requires `confirm_prod=true` and adds the `deploy-prod` (`human_admin`) gate |
| `POST /api/releases/:id/cancel` | cancel the chain; only the current run is canceled, completed stages are untouched |
| `GET /api/runs`, `GET /api/runs/:id` | run list / detail |
| `GET /api/runs/:id/log` | incremental log tail (`?from=` byte offset) |
| `POST /api/runs/:id/cancel` | cancel (forwarded to the runner) |
| `GET /api/runs/archive` | archive list (runs rotated out by `CICD_RUN_KEEP`, with log sizes) |
| `POST /api/runs/:id/restore` | restore a run + its log from the archive (needs `?role=human_admin`) |
| `DELETE /api/runs` | clear run records (needs `?role=human_admin`) |
| `GET /api/deployments`, `DELETE /api/deployments` | deployment history / clear |
| `GET /api/deployments/:id` | one deployment record (`run_id`, `probe` result; after a release the control plane probes `probe.url` once and records `ok`/`fail`/`err`/`skip`) |
| `POST /api/deployments/:id/diagnose` | AI diagnosis of the run behind that deployment (404 if the run was trimmed) |
| `GET /api/environments` | cloud environments: projects / targets / latest deployment grouped by `ssh_host`, read-only |
| `POST /api/environments/:host/snapshot` | submit a fixed read-only snapshot for a configured host (`docker ps` + `k3s kubectl get nodes/pods/svc/deploy,sts`; Helm targets additionally get `helm list -A`). Any valid role; no free-form commands |
| `GET /api/environments/snapshot/:job` | snapshot job state and log for console polling |
| `POST /api/environments/:host/actions` | controlled actions: `helm-history` / `docker-logs` need any valid role; `rollout-restart` / `docker-restart` need `human_admin`. The request carries only `project_id` / `target` / `action`; commands are assembled server-side from target config |
| `GET /api/environments/actions` | cloud-environment action audit (`?host=&since=&until=&limit=`): action, role, job_id, submit state |
| `GET /api/audit/access` | authorization audit (`?user=&resource=&since=&until=&limit=`): every gate allow/deny |
| `GET /api/config/llm`, `PUT`, `POST /api/config/llm/test` | LLM config (masked) / save / connectivity test |
| `POST /api/runs/:id/diagnose`, `POST /api/runs/:id/diagnosis/adopt` | AI diagnosis (any valid role, max 3 per minute globally; a cache hit on the same run is free) / adopt into the knowledge base |
| `GET /api/kb`, `POST /api/kb`, `DELETE /api/kb/:id` | knowledge base |
| `GET /api/fs/roots`, `GET /api/fs/list` | directory browsing (the control plane checks the prefix first, then the runner `EvalSymlinks` and compares roots, so symlink escapes are hidden) |
| `GET /api/config/ssh-defaults` | SSH fallback config (pre-fills the console form) |
| `GET /.well-known/agent-card.json` | A2A Agent Card (public discovery, lists 5 read-only capabilities) |
| `POST /a2a` | A2A JSON-RPC: `message/send`, `tasks/get`, `tasks/cancel` |
| `GET /peer/health`, `GET /peer/tools` | peer signed surface (HMAC, `?node=&ts=&nonce=&sig=`) |
| `POST /peer/invoke`, `POST /peer/relay` | invoke a read-only capability with args; relay is retired (410) |

### Full release chain

`POST /api/projects/:id/release` splits one release into four stages instead of chaining everything
into a single runner job:

```text
build (local Docker build/push, produces image_ref)
  → local (local Docker / k3s, optional)
  → test (test host, 8080 by default)
  → prod (production host, manual confirmation + host port required)
```

- Every stage is its own run; a failure stops at the current stage. Later stages reuse the same
  `image_ref` and never rebuild.
- With `auto=true`, build/local/test advance automatically; **the production stage always stops at
  `ready`**, waiting for `advance` with `confirm_prod=true`.
- With `auto=false`, every stage needs a manual `advance`.
- An explicit `environment` (or `env`) always wins. Without one, the target name is matched against
  environment words: `测试`/`staging` means test, `生产`/`线上`/`正式`/`prod`/`prd` means production.
  `local-k3s`, a name containing `本地/local`, `environment: "local"`, or a kubectl/helm target
  without `ssh_host` counts as local.
- One target per environment by default (`primary_target` first, otherwise the first one). A project
  can pin the order with `release_chain: ["TargetA", "TargetB"]`; an explicit chain does not get the
  local/test/prod slots added automatically.
- Most projects in this repo have no local target, so the plan keeps a "local stage not configured,
  will be skipped" warning and goes straight from build to the test stage.
- Build platforms: an explicit `build.platforms` wins; otherwise, as soon as the chain contains an
  SSH remote target, `linux/amd64` is the default. A top-level local-k3s deploy with remote SSH
  targets must not reuse the host's arm64 build.
- Pre-build gates: `build.pre_steps` is a list of `{label, argv, timeout_s?, cwd?, env?}` commands
  placed before the docker build step. A non-zero exit fails the whole job and the build never runs,
  so a project can turn its own self-check into a hard gate (lume-blog uses `make pre-publish`:
  privacy scan plus the llms.txt drift check). `argv` must be non-empty; `label` defaults to
  `pre_steps[i]` and `timeout_s` to 300.
- SSH image transport: with `ssh_transfer=true` the local tar uses a fixed path and is overwritten;
  the remote deletes it inside the same SSH script right after `docker load`, so the runner never
  needs `rm` allowed.
- State advances through `GET /api/releases/:id`: the page polls every 1.5 s. No background threads —
  close the page and the chain sits at its current stage until you come back.
- Chains live in the `releases` table; `CICD_RELEASE_KEEP` bounds the count and only terminal chains
  are trimmed.

Project cards gained a "full release" entry and a chain status bar; the dialog shows stages, ports,
production confirmation and a live log link.

### Release environments and ports

A target may declare `environment: "test" | "prod"`; when it does not, the environment words in
its name decide (see the rules above). Targets that match nothing stay unknown — mark production
targets explicitly rather than relying on a name.

- Test targets: `ssh_probe_port` defaults to `8080` (old `8081/8082` values in config are no longer
  honored). An explicit override at release time still works.
- Production targets: the configured `ssh_probe_port` is not a default — `POST
  /api/projects/:id/deploy` (and `pipeline` / `rollback` / webhook) must receive `port`, otherwise 400.
- `ssh_container_port` is the port the app listens on inside its container; it is not a release-time
  choice.
- Test `8080` is an exclusive slot: an SSH Docker release first removes old containers publishing
  8080; a k3s Helm release removes old containers over SSH and deletes every K8s Service exposing
  8080, so the newest app gets it. The cost is clear-then-deploy: if the new release fails, the old
  app does not come back automatically.
- Helm test targets also need `ssh_host` / `ssh_user`, so the old occupant of 8080 can be released
  over SSH.

When the k3s API port 6443 is not reachable (some providers keep it closed in the security group),
compose's `k3s-tunnel` forwards the remote 6443 to `k3s-tunnel:16443` over SSH, and the runner's
`kubectl` / `helm` reach it through a `data-docker/kubeconfig-<env>-k3s.yaml` whose `server` is
`https://k3s-tunnel:16443` and which carries `tls-server-name: 127.0.0.1` to pass k3s' self-signed
certificate check. Point the tunnel at your host with `K3S_TUNNEL_SSH_HOST` /
`K3S_TUNNEL_SSH_KEY` in `.env`. The remote host's containerd also has to be configured with Docker
Hub mirrors (`docker.m.daocloud.io`, `docker.1ms.run`); otherwise `rancher/mirrored-pause` cannot
be pulled and pods stick in `ContainerCreating`.

The console "cloud environments" page is mostly read-only: it groups projects, targets and the latest
release by `ssh_host`. "Read-only snapshot" submits a fixed-command runner job for that host and shows
`docker ps` plus `k3s kubectl get nodes/pods/svc/deploy,sts`; for Helm targets the runner additionally
runs `helm list -A` with its own `helm` and the target's kubeconfig (through k3s-tunnel, no host-side
helm needed). It writes no runs, and opens no interactive shell.

Each project on that page also has controlled actions: Helm targets get `helm history` and
`rollout restart`; SSH Docker targets get `docker logs --tail 200` and container restart. Read-only
actions work for any valid role, the two restarts require `human_admin`. Clicking opens an action
dialog that submits immediately and shows target context, permission gate, live output and final
state. Action parameters come only from target config (`release_name` / `namespace` / `kubeconfig` /
`ssh_container`); the request body only selects `project_id` / `target` / `action` and never carries
a free-form command. Submissions land in the `env_actions` table, the page shows the last 5 audit
entries, and when a job ends the runner's `done/failed/canceled` is written back as
`success/failed/canceled` so the audit does not sit at "submitted" forever.
Snapshots are only allowed for `ssh_host` values already configured on a project; the commands are
hard-coded in `env_snapshot_script()` in `src/exec.lume` and there is no input box in the console.
New actions should keep following preset action + runner + audit, never an arbitrary shell.

```bash
curl -u "cicd:$CICDKIT_BASIC_PASS" -X POST \
  'http://127.0.0.1:18107/api/projects/demo-project/deploy?role=human_admin' \
  -H 'content-type: application/json' \
  -d '{"target":"prod-host","port":"8097"}'
```

The console's "release / pipeline" button pops a target-and-port confirmation; it will not submit a
production target with an empty port.

## Identity, roles and the resource table

Roles follow "identity and authorization kept separate" from the internal "identity vs authorization" note: the Basic Auth
user is the identity, `/auth/accounts.json` is that user's local role grant. Compose defaults to
`CICD_ACCOUNTS_ENFORCE=1`; `make auth` generates a primary account for the current
`CICDKIT_BASIC_USER`, and if `CICDKIT_APPROVER_USER` is set it appends a separate final-approval
account that only has `human_admin`:

```json
{"accounts":{"cicd":{"roles":["agent_operator","human_admin"],"title":"Basic Auth user"}}}
```

After that `?role=` may only name a role the account holds; naming an ungranted role grants nothing.
A missing account table, an unregistered user or an account without roles is fail-closed. The audit
`actor` is written as `cicd (human_admin)`, which answers "who clicked it". Local unauthenticated
development can set `CICD_ACCOUNTS_ENFORCE=0` to go back to the old `?role=` mode; `CICD_ROLE_MAP`
remains only as a compatibility path for old deployments.

Authorization has moved from roles hard-coded in routes to a resource table:
`/auth/resources.json` registers `resource → allowed actions + minimum role`, and routes only call
`access.decide(user, resource, action)`. `make auth` generates it from
`scripts/resources.default.json` on first run; the default table carries `defaults_version`, so
upgrades only add missing resources and never overwrite hand-edited entries. Once versions match it
stops adding, so a default resource an admin deleted does not reappear on the next `make auth`.

Current default table:

| Resource | Actions | Minimum role |
| --- | --- | --- |
| `agent-query` | `read` | `agent_operator` |
| `project-read` | `read` | `agent_operator` |
| `project-visits` | `read` | `human_admin` |
| `project-admin` | `create` / `scan` / `generate` / `update` / `delete` | `human_admin` |
| `project-run` | `build` / `pipeline` | `agent_operator` |
| `project-inspect` | `validate` / `probe` | `agent_operator` |
| `deploy-publish` | `publish` | `agent_operator` |
| `run-read` | `read` | `agent_operator` |
| `run-admin` | `clear` / `restore` | `human_admin` |
| `run-control` | `cancel` | `agent_operator` |
| `run-adopt` | `adopt` | `human_admin` |
| `run-diagnose` | `read` | `agent_operator` |
| `deployment-read` | `read` | `agent_operator` |
| `deployment-admin` | `clear` | `human_admin` |
| `deployment-diagnose` | `read` | `agent_operator` |
| `kb-read` | `read` | `agent_operator` |
| `kb-write` | `write` / `delete` | `human_admin` |
| `llm-read` | `read` | `agent_operator` |
| `llm-config` | `update` / `test` | `human_admin` |
| `fs-browse` | `read` | `human_admin` |
| `env-snapshot` | `read` | `agent_operator` |
| `env-action-read` | `read` | `agent_operator` |
| `env-action-mutate` | `restart` | `human_admin` |
| `audit-read` | `read` | `agent_operator` |
| `deploy-prod` | `promote` | `human_admin` |

Read-only data endpoints are covered too: projects, runs, deployments, the knowledge base, masked LLM
config, cloud environments, environment action audit and authorization audit all go through a
`*-read` resource. Visitor stats can contain visitor IPs/regions, so they are registered separately as
`project-visits` and only allowed for `human_admin`. With identity binding on, the default is deny;
the legacy `?role=` mode keeps "logged in with Basic Auth means readable" so migrating does not lock
every read-only page at once.

Releases still keep the `CICD_DEPLOY_APPROVAL` approval chain; the resource table merely filters out
identities that are not allowed to publish at all, and even in `off` mode "publish without a role" is
no longer possible. A missing resource table, an unregistered resource or action, or a role below
`min_role` all deny. To add an action, change `scripts/resources.default.json` first and then name the
resource/action in the route — no more role branches inside routes.

Every gate decision also writes an `access_events` audit row: user, role, resource, action, allow/deny
and the deny reason. Run logs and environment snapshots are polled at 1.5 s, so only denials are
recorded there, not every allow, which would flush the audit retention window within seconds. It
divides work with `env_actions`: `access_events` records "who was allowed or denied to do this",
`env_actions` records "did the environment action actually run". The console has an "audit" page with
two views — "authorization decisions" (filter by user or resource) and "environment actions" (filter
by host); both support a time range (`since` / `until`, Unix seconds) and export the current result as
JSON. The audit keeps 5000 entries by default (`CICD_AUDIT_KEEP`, minimum 100) and trims the oldest
after every write, so long uptime does not bloat SQLite. Environment action audit has its own
`CICD_ENV_AUDIT_KEEP` and trims only terminal records; a `submitted` action may still have a runner
job in flight and must be kept until the final state is written back.

Credential files land in `~/.config/cicdkit-lume` (`htpasswd`, `username`, `prometheus.pass`,
`health-header`, `accounts.json`, `resources.json`). The first browser visit pops a Basic Auth dialog;
curl and scripts must send `-u "<user>:<password>"`. Container health checks and Prometheus scrapes
use the same derived files, so re-run `make docker` after editing `.env`.

- **The Basic Auth account is the business identity**: once `cicd` authenticates, its roles come from
  `roles` in `/auth/accounts.json`, and the top bar only offers those. `CICD_DEFAULT_ROLE` merely
  decides which role is selected on first load.
- Metrics live at `/metrics/cicdkit`: `/metrics` is hard-wired by lume's agent-httpd and cannot be
  changed at the script level.
- Histograms only cover runs made after this change: the runner gained `started_ts`/`ended_ts` and old
  records do not have them.
- The identity boundary is `HTPASSWD_FILE` + role passwords: Lume cannot read request headers, so the
  upstream's `X-API-Token` is not implementable.
- Parallel-run monitoring: `cicdkit-lume` has joined the internal monitoring stack's `cicd-monitor` network and Prometheus
  has a dedicated `cicdkit-lume` job scraping `/metrics/cicdkit`; the cutover steps are in
  `docs/PARITY.md` under "monitoring".

## Release approval gate

`src/guard.lume` imports `vendor/lume-core/lib/approval.lume` and uses **separation of duties**:

| Role | Actions |
| --- | --- |
| `agent_operator` | `execute` (build/pipeline) |
| `agent_reviewer` / `agent_reviewer_second` | first / second review |
| `human_admin` | `approve` (releases, config changes, data clearing, project edits) |

Production targets have three layers, all required:

- Full release chain: the production stage needs `human_admin` + `confirm_prod=true`, and **the
  approver must not be the initiator** (judged by Basic Auth user). Single-account deployments are
  rejected explicitly and need a second `human_admin` account to advance.
- Single-target deploy / rollback: when the target resolves to `prod` it likewise requires
  `human_admin` + `confirm_prod=true` and records a `deploy-prod` authorization audit;
  `CICD_DEPLOY_APPROVAL=off` does not skip this layer.
- webhook: a machine entry point cannot confirm production — a `prod` target is a straight 403.
  Production only goes through the full chain or a manual single-target confirmation.

Production targets should declare `targets[].environment=prod`; without it the fallback is the name
(生产/线上/正式/prod/prd counts as production, 测试/staging as test). A target matching
neither is treated as unknown and does not automatically get the production gate, so always mark new
production targets explicitly.

## Redaction

Both paths must stop plaintext secrets:

- **On write**: when the console sends back `********` on a `PUT` to a project or LLM config, it means
  "keep it unchanged"; `merge_secrets` guarantees the stored value stays the old one.
- **On read**: `GET` never returns plaintext. Run logs, environment action output (`docker logs` /
  `helm history`) and diagnosis prompts all pass through `mask_log()` (`SECRET_RE` / `KEY_RE` /
  `BEARER_RE`), because build args legitimately contain `--build-arg LLM_API_KEY=...` and
  `-e *_VISIT_PIN=...`. Project detail also masks secret-keyed entries in `build.build_args` and
  `ssh_run_args`; `secret:<name>` references stay readable and are restored on `PUT`. The control plane
  still masks when reading old logs, and logs the runner writes are redacted before they hit disk.
- **The LLM key no longer lives in `store.db`**: `settings.llm` only stores `api_key_ref`; the real
  value is in `.data/secrets/llm_api_key` (0600). Old databases migrate on first read, so backing up
  `store.db` no longer leaks the LLM key.
- **On the runner's write side**: log lines pass through `redactLog()` (`KEY=VALUE`, `sk-`, Bearer,
  `?secret=`, `sshpass -p`, …), and the `$` command line plus step argv returned by `GET /jobs/:id`
  use the same masking. A secret that reaches stdout never lands on disk verbatim.
- **Infrastructure metadata by role**: `ssh_host` / `ssh_user` / the release stage's `host` / a
  deployment's `cluster` come back as `********` for `agent_operator` and verbatim for `human_admin` /
  `agent_reviewer` / `agent_reviewer_second`. Project lists, project detail, overview, release
  plan/detail and deployment records all go through this layer, and a `PUT` refills masks from the
  database so `********` is never stored as a real host.

### Preflight and path remapping

Migrated projects carry absolute paths from "inside the cicdkit container"; a host-side runner must
rewrite them to real local paths or the very first step fails:

```bash
make preflight     # check: do build.context / Dockerfile / kubeconfig / ssh key really exist
make remap         # dry run: print "old path → new path (exists/missing)" per PATH_MAP
make remap-apply   # back up store.db first, then write
```

`PATH_MAP` is a comma-separated "old prefix:new prefix" list, e.g. a local migration (replace
`<workspace-root>` with your own workspace root):

```bash
PATH_MAP="/app/data:$PWD/../cicdkit/data-docker,/workspace:$HOME/<workspace-root>/work" \
  LUME_DATA=./.data APPLY=1 ./vendor/lume/bin/lume scripts/remap_paths.lume
```

- Replacement is purely by prefix, not by field name, so paths inside `helm_values` and `run_args` are
  fixed too.
- Directory existence is judged by comparing parent directory entries (`read_file(dir)` returns null
  and `files(missing dir)` returns `[]`; neither built-in is usable as a direct predicate).
- When a kubectl/helm/local-k3s kubeconfig is empty, `CICD_DEFAULT_KUBECONFIG` is enough (preflight
  reads that env var); private key and kubeconfig paths do not need to be hard-coded into projects.

### Sanitizing plaintext secrets in history

Real history has the LLM key and `*_VISIT_PIN` stored in `build.build_args` (a map, or flattened into
`--build-arg K=V`) and in `ssh_run_args`. The read path already blocks them, but the database still
holds plaintext, and anyone who can read `store.db` or a backup gets it. Two steps:

```bash
make sanitize          # dry run: list "which project, which field" matches; never print plaintext
make sanitize-apply    # back up store.db first, then write
```

- The rule lives in `redact.mask_values()` (store_test asserts it): string forms go through
  `mask_log()`, map forms (`build_args: {LLM_API_KEY: "sk-..."}`) are replaced wholesale with
  `********`, never leaving an `sk-********` remnant; `secret:` references are skipped and not masked
  twice.
- The JSON of historical runs/deployments contains the command lines that were executed, so it is
  sanitized at the string level too (reported separately as `history:`).
- Idempotent: a second run reports everything `clean`.
- **It is lossy**: those arguments become `********` and builds that rely on them to inject secrets
  break. The fix is the next section: `make migrate-args-apply` turns the masks into `secret:<name>`
  references with the value in `.data/secrets/`, so builds keep working and logs never show the key.

### Secrets in build args (`secret:<name>`)

Sanitizing replaced the secret values in `build_args` with `********`, so builds stopped working.
They are now **references**:

```bash
make migrate-args        # dry run: list the ******** → secret:<name> mapping
make migrate-args-apply  # write it (backs up store.db first)
make secret NAME=lume_crm_llm_api_key VALUE=sk-...   # real value only into .data/secrets/<name> (0600)
```

- Reference syntax: a value in `build_args` is `secret:<name>`, pointing at `<LUME_DATA>/secrets/<name>`
  (one line).
- Resolution is in `src/secrets.lume` and translation in `exec.build_steps`: the command line only
  carries `--build-arg LLM_API_KEY` (no `=value`), the value goes into the step's `env`, and docker
  reads it from the process environment — so **argv, logs and `ps` output never contain the secret**
  (the runner prints argv, not env).
- Why not control-plane environment variables: Lume's `env()` masks names containing
  `API_KEY / TOKEN / SECRET / PASSWORD / CREDENTIAL` to `null`, and build args are exactly the things
  called `*_API_KEY`, so that route cannot read them at all.
- A missing file does **not** degrade to an empty value: the build is refused and the missing file is
  named: `构建参数 LLM_API_KEY：缺少密钥文件 ./.data/secrets/lume_crm_llm_api_key`.
- Measured against a real container pair: a Dockerfile with `ARG LLM_API_KEY` + `RUN test -n
  "$LLM_API_KEY"` sees the value and builds, while the secret string appears nowhere in the log and
  the command line only shows `--build-arg LLM_API_KEY`.
- Naming rule `<sanitized project>_<lowercased arg>`, only `[A-Za-z0-9._-]` allowed (it becomes a path,
  so `/` and `..` are rejected).
- `0600` is the default for host-side runs (`make dev` / `make runner`). Under compose the control
  plane is uid 10001 and cannot read host `0600` files, reporting "secret file unreadable (permission
  or container uid mismatch)" — then `chmod 0644 .data/secrets/*` and `chmod 0755 .data/secrets`, or
  store secrets in the container's own volume.

## A2A and the peer surface (replacing `internal/a2a`)

Two surfaces coexist, shaped like upstream cicdkit's `internal/a2a`, and every capability is
**read-only**: project overview, recent runs, recent deployments, knowledge-base summary,
capability self-description. Write primitives (triggering pipelines, deleting projects, SSH, registry
operations) never enter either surface — releases only go through the human approval gate.

> Runnable example: `make a2a-demo` (read the Agent Card, send a query, look it up by task id).
> Full parameters and error codes: [`docs/A2A-USAGE.md`](docs/A2A-USAGE.md).

- **Standard surface**: `GET /.well-known/agent-card.json` for public discovery; `POST /a2a` speaks
  JSON-RPC (`message/send` / `tasks/get` / `tasks/cancel`). Tasks land in SQLite (`a2a_tasks`) and the
  state machine uses the spec values (`completed` / `rejected` / `input-required` …); resuming is only
  allowed for `input-required` tasks to supply args, a terminal task gives `-32004` and an in-flight
  one `-32005`. The Card's url comes from `CICDKIT_A2A_PUBLIC_URL` (no Host header available, see the
  env table).
- **Peer surface**: `GET /peer/health` + `GET /peer/tools` + `POST /peer/invoke` (`POST /peer/relay`
  is kept but answers 410, retired upstream too). The signing protocol is byte-identical to
  `internal/a2a/peer.go` and interoperates with lume-a2a / tsm-hub directly:

  ```
  sig   = HMAC-SHA256(KEY, node \n ts \n nonce \n scope)
  GET   scope = "GET "  + path_only
  POST  scope = "POST " + path_only + "\n" + body
  derived: KEY = HMAC-SHA256(CICDKIT_PEER_ROOT, "peer:" + node)
  ```

  Inbound always uses the query (`?node=&ts=&nonce=&sig=`) because Lume route handlers cannot read
  request headers. The time window is ±120 s by default and signatures are compared in constant time.
  **derived mode never falls back to the shared key**: once ROOT is configured only derived keys are
  accepted (otherwise signing one valid string with the shared key would bypass the whole trust chain).

  With no credentials the surface is fail-closed (200 + `unauthorized:true` + reason, same as upstream).

One deliberate difference from upstream: `GET /a2a` returns 302 to `/` upstream; the Lume route
envelope cannot emit a `Location` header, so instead of a 302 without one it answers **405** and says
"JSON-RPC goes to POST".

## External CI trigger (webhook)

An entry point for external CI such as GitLab/Jenkins/CNB: they have no Feishu identity and no roles,
so they skip the role gate and prove themselves with a shared secret.

```bash
export CICD_HOOK_KEY=$(openssl rand -hex 24)   # unset means disabled, the endpoint returns 503
curl -u "cicd:$CICDKIT_BASIC_PASS" -X POST "http://127.0.0.1:8096/api/webhook/demo-project" \
  -H 'Content-Type: application/json' \
  -d "{\"secret\":\"$CICD_HOOK_KEY\",\"tag\":\"v1.2.3\",\"method\":\"ssh\",\"target\":\"prod-host\"}"
```

- `/api/*` is still behind Basic Auth: external CI needs the Basic credentials in addition to
  `CICD_HOOK_KEY`; it just does not participate in the role gate.
- Only `POST` is accepted; a missing `id` is 400, an unknown project 404.
- Put the secret in the body's `secret`: it avoids proxy logs, browser history and Referer. Old callers
  may still use `?secret=`, but new integrations should not. Lume's request object exposes no headers,
  so `X-Webhook-Secret` is not implemented.
- Every body field is optional: `tag` (overrides the automatic timestamp tag, only
  `[A-Za-z0-9][A-Za-z0-9._-]*`, max 128, otherwise 400), `method` (same allow-list, illegal → 400),
  `target` (unknown → 400), `port` (required for production SSH targets, otherwise 400).
- Success returns `202` and a `run_id` — that only means **accepted**; follow progress via
  `/api/runs/:id`.
- It triggers `pipeline` (build + deploy) and records `trigger` as `webhook`, so the run list shows
  whether a human or a machine started it.
- Self-test: `scripts/test_gate.sh` covers four rejection paths (503 / 401 / 404 / 400) against a
  temporary instance started with `CICD_HOOK_KEY=testkey`.

**Suggestion**: when exposing this externally, keep the webhook on an internal network or put it
behind `HTPASSWD_FILE`; a leaked key hands someone the ability to trigger a release at will. Is the
release itself still bound by `CICD_DEPLOY_APPROVAL`? — **No**: the webhook goes through
`jobs.start(..., "pipeline")`, the same path as clicking "pipeline", and the gate only guards
`/deploy`. If you need it stricter, omit `method` so it can only build.

## Scaffolding generation

`/api/projects/:id/generate` fills in two things: a `Dockerfile` (only if the project has none) and k8s
manifests (only when the deploy method is `kubectl-apply` / `local-k3s` and there is no
`manifest_path`).

- Languages are detected by marker files: `go.mod`→go, `package.json`→node,
  `requirements.txt`/`pyproject.toml`→python, `pom.xml`→java-maven, `build.gradle`→java-gradle,
  `Cargo.toml`→rust; anything unrecognized is an explicit error, never a guess.
- Preview by default: it returns `dockerfile` / `manifest` as two `{path, content}` blocks plus
  `config_updates`, and writes nothing.
- With `?apply=1` it writes and updates `build.dockerfile` and `deploy.manifest_path`, filling in
  `deploy.container` and `build.image_repo` only when they are empty.
- **Existing files are never overwritten**; every write is confined to the project's `build.context`
  (`..` escapes are rejected).
- A second call returns `needs_any: false` — idempotent.

## Self-tests

```bash
make test     # store 77 + exec 75 + access + generate 26 + a2a 47 + agent 15 + deploy-port 11 + release + gate 108 + runner go test
```

- `scripts/store_test.lume` (77): create/migrate/mask-merge/time columns/cleanup, including both forms
  of plaintext secret sanitizing.
- `scripts/exec_test.lume` (75): argv plan assertions (the four SSH steps, helm set order, missing
  kubeconfig).
- `scripts/access_test.lume`: identity binding, resource table, fail-closed, mask refill.
- `scripts/generate_test.lume` (26): scaffold generation and idempotency.
- `scripts/a2a_test.lume` (47), `scripts/agent_test.lume` (15): the A2A state machine and the
  Text2SQL allow-list.
- `scripts/deploy_port_test.lume` (11), `scripts/release_test.lume`: port slots and the full release
  chain.
- `scripts/test_gate.sh` (108): starts a temporary instance with the runner pointed at a dead port
  (`127.0.0.1:9`) and checks gate 403, local-store 404, `overview connected:false`,
  `health runner_ok:false`, project create/delete and static site 200. On failure it keeps
  `lume.log` / `store.db` / the second instance's log in `/tmp/cicdkit-gate-fail-<ts>/`.

## CI

`.github/workflows/ci.yml` runs "syntax → types → bundle → the whole self-test chain" as one build on
`ubuntu-latest` (push to main, pull requests, manual dispatch; older runs on the same ref are canceled
and the job times out after 25 minutes). It needs no secrets:

1. `npm ci` — `package-lock.json` is committed and `setup-node` uses the npm cache.
2. `make check` — `lume --check` over the entry point and every module.
3. `make typecheck` — `tsc -p tsconfig.json`, also a prerequisite of `make test`.
4. `make ui` — esbuild bundles `www/app.js`.
5. `make test` — store / exec / access / generate / a2a / agent / deploy-port / release / gate plus
   runner `go test`.

A clean checkout has no sibling directories, so `make vendor` pulls the release assets
(`LUME_VERSION` / `LUME_CORE_TAG`). On failure the `Keep failure evidence` step uploads
`/tmp/cicdkit-gate-fail-*/*` as the `gate-failure-evidence` artifact, so you do not have to dig
through the runner's temporary directory.

## Docker

```bash
make docker        # control plane + runner, two services → http://127.0.0.1:18107
make auth       # generate Basic Auth credentials into ~/.config/cicdkit-lume (no-op if present)
make backup     # online SQLite backup to .data/backups/store-<ts>.db, keeping BACKUP_KEEP (default 14)
make docker-logs
make docker-down
```

- The control plane listens on **18107** and is published to `127.0.0.1` only; the runner just
  `expose 8899` and never leaves the host.
- `./.data` is mounted **writable** (SQLite + logs) and `./.data/logs` is also mounted into the
  runner — both must point at the same volume, otherwise the console always sees empty logs (incremental
  reads are by byte offset).
- Project directories must be mounted into both containers **at the same absolute path**, otherwise
  the docker daemon cannot resolve `build.context`. Hence `PROJECTS_ROOT` (host project root, absolute)
  in compose is **required**, and `make docker` passes `PROJECTS_ROOT=$(WORK)` automatically; a bare
  `docker compose up` reports a missing required variable instead of silently mapping to `/projects`.
- `LEGACY_DATA` (default `../cicdkit/data-docker`) is mounted read-only at its original host path:
  the `ssh_key_path` / `kubeconfig` in project config store exactly that absolute path, and mapping it
  elsewhere only makes SSH miss the private key. `make docker` also points `CICD_DEFAULT_KUBECONFIG`
  at `<LEGACY_DATA>/kubeconfig-cicd`.
- `./.data/secrets/*` (written by `make secret`, 0600) stays readable for container uid 10001 under
  Docker Desktop (the host uid is mapped), so no need to relax it to 0644 for containers.
- The lume binary comes from an existing image (`LUME_BIN_IMAGE`, default `lume-bin:0.14.2`): lume is
  a static single C binary and the release assets are unreachable from this machine's network.

## Known limits and operational notes

- **Role identity binding is on by default**: compose injects `CICD_ACCOUNTS_ENFORCE=1`, so roles can
  only come from the account table entry matching the Basic Auth user; a missing table, an
  unregistered user or no roles is fail-closed. Only an explicit `CICD_ACCOUNTS_ENFORCE=0` returns to
  the old self-reported `?role=` mode. `CICD_ROLE_MAP`'s `?pass=` still travels in the query as a
  compatibility path for old deployments and should not be used for new ones; the console keeps
  passwords in `sessionStorage` only, never persists them, and clears old ones when identity mode is
  on. Even so, a query can end up in a reverse proxy's access log, so production should use Basic Auth
  identity mode. Another trap: `env()` masks names containing `TOKEN`/`SECRET`/`PASSWORD` to `null` for
  the script layer, so this variable can only be called `CICD_ROLE_MAP` (naming it
  `CICD_ROLE_TOKENS` would always read empty and look like "none of the passwords work").
- **`patch_run` is read-modify-write with no transaction** (Lume's SQL guard exposes no transactions
  and there is no in-process mutex). What is done is "do not write when the stage did not change", to
  minimize the number of writes; two tabs watching the same run still have a very narrow overwrite
  window.
- **Reconciliation on startup**: at process start, every `running` / `queued` run in the database is
  asked of the runner once — still there means keep it, a job lost to a runner restart is marked
  `interrupted` (existing `jobs.sync` semantics), and an unreachable runner changes nothing. Previously
  reconciliation only happened while the console was polling, so nobody watching left "running" rows
  from days ago.
- **The post-release probe sends HTTP from the control-plane process**: the URL is the project's
  `probe.url`, the timeout is `probe.timeout` (6 s default, 15 s max), and the result only goes into
  the deployment record (`ok`/`fail`/`err`/`skip`); it never changes the release verdict. Inside a
  container, a `127.0.0.1` target probes the container itself, so that result is indicative only;
  a project without `probe.url` records `skip`. https targets depend on the image's CA bundle: static
  lume is built for Debian's OpenSSL default paths, which alpine does not have, so the image sets
  `SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt` explicitly (without it everything is
  `TLS handshake failed`). A target blocked by a security group or port policy also records `err` —
  that is "the control plane cannot reach it", not "the site is down".
- **`sql_query` returns at most 200 rows per call**: excess is silently truncated. `store.run_rows()` /
  `deployment_rows()` therefore always carry `LIMIT/OFFSET`, and metrics plus history sanitizing page
  through in 200-row batches; new queries should never be unbounded full-table scans.
- **Log reads go through the runner's range endpoint**: `GET /jobs/:id/log?from=…&max=…` returns at
  most 256 KiB per call and the control plane prefers it; only when a runner restart lost the job or
  an old run has no `job_id` does it fall back to reading the whole file from the shared log directory.
- **Logs above 16 MiB have two layers of fallback**: the runner caps the file at
  `RUNNER_LOG_MAX_BYTES` (16 MiB − 8 KiB by default) and appends a cap marker; the control plane's
  `read_file` **throws rather than truncates** on an oversized file, so the endpoint wraps it in
  `try()` — an old runner or an artificially huge log still returns 200 with `truncated` / `log_note`,
  the console shows a banner, and the full log lives at `<LUME_DATA>/logs/<run_id>.log`.
- **`write_file` is also capped at 16 MiB**: the control plane cannot produce huge files through the
  DSL (the 17 MiB log sample in the self-test is pre-created by the Makefile with `dd`). The runner is
  Go and its log writes are not limited, but reading it back is, which is why the cap exists.
- **Archives are retained by count**: `runs_archive` + `logs-archive/` are bounded by
  `CICD_ARCHIVE_KEEP` (default 1000) with the oldest trimmed after each archive; `CICD_RUN_KEEP`
  governs active runs and the two are independent. Logs above 16 MiB cannot be archived —
  `log_archived=false` and the original file stays in `logs/`.
- **SQLite uses WAL**: lume's SQL guard does not allow `PRAGMA` (`sql_write` only takes DML/`CREATE
  TABLE`, `sql_query` only `SELECT`), so the container entrypoint `entrypoint.sh` runs
  `sqlite3 store.db 'PRAGMA journal_mode=WAL;'` once before lume opens the database; `journal_mode` is
  a file-header property and later connections inherit it. **Back up `.data/store.db-wal` and
  `store.db-shm` too**, or stop the container before copying (the WAL may hold un-checkpointed
  commits). An entrypoint failure does not block startup and falls back to the rollback journal.
- **Per-IP rate limiting is on by default** (`RATE_LIMIT_RPS=20`): token buckets live in POSIX shared
  memory keyed by peer IP (`X-Forwarded-For` is trusted only with `RATE_LIMIT_TRUSTED_PROXIES`). Set it
  to 0 to disable even with Basic Auth off; behind a reverse proxy always configure trusted proxies,
  otherwise every client shares the proxy's bucket.
- **The slow-path worker pool is tunable via `LUME_WORKERS`** (default 8): each worker is a forked
  process costing roughly 15-18 MB resident when idle, but **its peak is not constant** — every worker
  has its own GC heap (collection threshold counted in 16 MB of allocations), so the peak scales with
  the data one request handles. Measured lesson: the old `/metrics/cicdkit` pulled the whole `runs` and
  `deployments` tables and JSON-parsed them on every scrape (2.4 MB per call); a single worker peaked
  around 100 MB, and 24 workers blew through the 2 GB limit (1.4-1.58 GB, monotonic growth, only reset
  by recreating the container). Metrics now aggregate in SQL (next bullet), so a worker sits at
  20-25 MB and 8 workers measure ~95 MB per container. **Do the multiplication before raising the
  worker count**: budget ≈ workers x per-worker peak, not workers x 15 MB idle. Too small a pool lets
  two 150 s diagnosis requests block the API; on memory pressure lower it to 4 and accept queuing.
- **GC now has two knobs** (set explicitly in `docker-compose.yml`: `LUME_GC_CEILING=8M`,
  `LUME_GC_REQUEST_BYTES=2M`): the first caps the doubling GC threshold (lume defaults to 16 MB; this
  service pins 8 MB because a worker's peak is 20 MB anyway, so letting the threshold climb to 16 MB
  only delays the sweep); the second is the **per-request collection** trigger — when one request has
  allocated more than that, the VM collects and trims at the request boundary instead of waiting for
  the global threshold. Both are 0-to-disable (ceiling 0 means unbounded). Same measurements as above:
  with the metrics fix plus these knobs the container fell from 95-106 MiB to ~60 MiB and grew only
  1.7 MB across four minutes of Prometheus-only scrapes.
- **The pool has a second, elastic layer; `WORKER_MAX_REQUESTS` is the retirement safety net**:
  `LUME_WORKERS=8` is the **resident** count, not the ceiling. When all 8 slots are busy and
  connections are waiting, lume forks burst workers up to `WORKERS_MAX` (unset here, so the default
  `2 x LUME_WORKERS = 16`; idle extras are reaped after 30 s). Budget memory for 16 workers, not 8.
  The same compose block pins `WORKER_MAX_REQUESTS=2000`: a worker exits after serving 2000 requests
  and the master swaps in a fresh COW child. Pool workers are long-lived, so memory they retain
  (a big render, a fat cached mapping) can only be reclaimed by GC while the process lives; retiring
  it hands the whole heap back to the kernel for the price of one fork.
- **`lume_*` metrics expose worker memory**: `/metrics/cicdkit` carries `lume_rss_bytes`,
  `lume_gc_pending_bytes`, `lume_gc_threshold_bytes`, `lume_gc_ceiling_bytes`,
  `lume_gc_request_bytes`, `lume_gc_collections_total` and `lume_pid`, read from lume's `vm_stats()`
  builtin. They are **per-process samples from whichever worker served the scrape** — do not sum them
  into "total memory"; every series carries a `pid` label, so `max by (pid) (lume_rss_bytes)` finds the
  fattest worker and `count by (pid)` counts the live ones. Do not try to join on the `lume_pid` value
  itself: it only marks which process answered. Note the limit that follows from prefork: **one TCP
  connection is served by one worker for its whole life**, and Prometheus reuses connections, so a
  scrape target can report the same pid for minutes (`count by (pid)` showing 1-2 series is normal,
  not "the other workers are silent"). curl the endpoint by hand to rotate pids (each new connection
  lands on another worker). `lume_gc_pending_bytes` is sampled
  mid-request and walks in fixed steps (~283 KB per request here), which is how you back out the
  per-request allocation. An older binary without `vm_stats` makes the block silent instead of 500.
- **`/metrics` aggregates in SQL instead of parsing whole tables**: status counts are `GROUP BY status`,
  probe outcomes `GROUP BY json_extract(json,'$.probe.status')`, and stage durations use
  `json_each(json,'$.stages')` plus `SUM(CASE WHEN d <= le)` to compute every bucket in one pass
  (already cumulative, the caller must not accumulate again). `scripts/metrics_test.lume` pins every
  number down with 37 assertions and runs as part of `make test`; output was byte-identical to the old
  implementation on the live database.
- **SQLite cannot create indexes**: the DDL guard only allows `CREATE TABLE`, `CREATE INDEX` is
  rejected. At a couple hundred records it does not matter; once records grow a hundredfold, list
  queries slow down and the storage layer has to change rather than being pushed harder.
- **The runner's job table is in memory only**: a restart loses it, and the control plane marks still-
  running runs `interrupted` (no longer "running" forever).
- **The A2A task table is bounded**: every `message/send` inserts a row, 1000 retained by default
  (`CICD_A2A_TASK_KEEP`, minimum 10). Only terminal states (`completed`/`rejected`/`canceled`, …) are
  trimmed; `submitted`/`working`/`input-required` never are, so queued work is not deleted. Task rows
  hold only capability name, args and result summary — no log text.
- **The peer surface is not encrypted**: signatures prevent forgery and tampering, but transport is
  plaintext; never send passwords, keys or ID numbers over it. Replay protection is only time-window
  based (the same nonce replayed within the window still passes).

## Not done / accepted trade-offs

- The six A2A endpoints (`/.well-known/agent-card.json`, `/a2a`, `/peer/health|tools|invoke|relay`)
  were not ported: they all rest on the Go-side peer signing/allow-list system (`CICDKIT_PEER_*`), and
  moving Linux inter-process semantics into lume buys little. If agent-to-agent calls are needed,
  stand up a separate lume-side peer surface.
- `tag_strategy=git-sha` is dropped in favor of a uniform timestamp tag (the webhook can pin one via
  the body's `tag`).
- The `X-Webhook-Secret` header is not supported; the secret only travels in the query.
- The generator only fills in a Dockerfile and k8s manifests; nginx/static sites and compose files are
  not generated.
- Clearing runs does not delete log files, only the database records.
- `interrupted` is a new terminal run state; an old UI that does not know it can display it as
  "failed".

## Version

`vendor/.vendor-stamp` records the binary version and where the library came from. A local sibling
checkout is preferred when present (most recent measurement: lume `0.15.3` + lume-core working tree
`c2fd706`, i.e. tag `v0.15.1`); a standalone clone pulls `LUME_VERSION` (default `v0.15.3`) /
`LUME_CORE_TAG` (default `v0.15.1`) from GitHub releases.

Note that an **image tag is not a binary version**: tags like `lume-bin:0.14.x` are just local build
labels. Check what actually runs with `docker exec cicdkit-lume lume --version` instead of trusting
the tag.

- `vendor/lume-core/lib/*.lume` is **committed**: `src/guard.lume` imports it by source path.
- `vendor/lume/bin/lume` is **not committed**: platform-specific and large, so run `make vendor` once
  after cloning.
- `vendor/.vendor-stamp` is **not committed**: the vendor script regenerates it from the local source.
