# cicdkit-lume

[English](README.md) | **中文**

**用 Lume 控制面 + 薄 runner 取代 [cicdkit](https://github.com/erishen/cicdkit)**。

原来的 cicdkit 是一个 1.3 万行 Go 服务（Web + 调度 + 构建/部署执行 + LLM + 知识库全在一个
进程、一个 232MB 镜像里）。这里把它拆成两半：

| 组件 | 职责 | 形态 |
| --- | --- | --- |
| **控制面**（本仓 `.lume` 代码） | 静态站 + SPA 回退 + 全部 JSON API、项目/运行/部署状态（SQLite）、发布审批闸门、LLM 诊断与知识库、探针、**把项目配置翻译成 argv 执行计划** | Lume 单进程（DSL，无后台线程） |
| **runner**（`runner/`） | 只按收到的 argv 逐条执行 `docker` / `kubectl` / `helm` / `ssh` / `scp`，把输出按字节流写进日志文件 | Go 单二进制，内网 HTTP，无业务逻辑 |

cicdkit 进程和镜像可以整个下线：控制面不再 proxy 任何上游，`/api/*` 全部本地实现。

## 为什么拆

`TODO.md` P14 已定：lume DSL 永久不合并 `spawn` / `proc`——DSL 里拿不到子进程。所以
「谁来真正跑 `docker build`」只能在 DSL 之外解决。三个候选形态（A 在 DSL 内硬塞进程、
B 控制面 + 薄执行器、C 把 cicdkit 降级成 runner）里选了 **B**：控制面保留全部决策，
执行器只做无状态执行和日志落盘，职责边界清楚，两边都能单独替换。

## 技术栈

| 组件 | 角色 |
| --- | --- |
| **lume**（framework 二进制） | HTTP 服务：`server{}` + 路由 + SPA 回退 + 大静态文件流式发送 |
| **lume-core** | 语言核心 + `lib/*.lume`；`src/guard.lume` import `approval.lume` 做发布闸门 |
| **SQLite**（lume 内建） | 项目 / 运行 / 部署 / 知识库 / 配置，单文件 `store.db` |
| **React 18 + TypeScript** | 控制台 SPA，esbuild 打包成 `www/app.js`，由 docroot 直接伺服 |
| **Go**（`runner/`） | 执行器，`CGO_ENABLED=0` 静态编译，单二进制 |

## 目录

```
cicdkit_lume.lume        Lume 入口：server{} + Lume 路由（原生，不再 proxy）
src/store.lume           SQLite 存储：项目/运行/部署/KB/配置 + 旧 store.json 一次性导入
src/redact.lume          脱敏：配置读取回填掩码 + 日志读出侧 mask_log()
src/validate.lume        项目配置校验（与 cicdkit 的校验规则对齐）
src/exec.lume            argv 计划生成器（build / push / deploy / ssh）+ runner 客户端
src/jobs.lume            运行生命周期：启动、同步、取消、日志尾、部署落账
src/app_api.lume         全部 API 实现（项目 CRUD/动作/运行/部署/KB/LLM/诊断/目录）
src/guard.lume           发布与写操作的审批闸门
src/web/                 React 控制台（api.ts + app.tsx）
runner/                  Go 执行器（main.go + go.mod + Dockerfile）
www/                     docroot：index.html + app.css + 构建产物 app.js
scripts/                 自测与运维脚本（见下）
vendor/lume-core/lib/    lume-core 共享模块（入库，带版本戳）
```

## 快速开始

前置：Node 18+、Docker CLI、本机 `lume` 二进制（`make vendor` 会准备）。

```bash
make vendor     # 同步 lume 二进制 + lume-core/lib
make runner     # 另开一个终端：编并启动 runner（127.0.0.1:8899）
make dev        # 打包前端 + 起控制面 → http://127.0.0.1:8096
```

runner 推荐跑在**宿主机**（`make runner`）：`docker.sock`、`kubectl`、`~/.ssh` 都是现成的，
也不存在「容器内路径 ≠ 宿主路径」导致 `docker build` 找不到 context 的坑。

单独构建 / 校验：

```bash
make check      # lume --check 遍历入口 + 所有模块
make ui         # esbuild 打包 → www/app.js
make test       # 自测：store 77 + exec 75 + generate 26 + a2a 47 + agent 15 + deploy-port 11 + 闸门 108 + runner go test（临时实例，不碰真实数据）
make plan       # 对着真实项目把 argv 计划干跑一遍（迁移前先看它要跑什么）
make smoke      # 对运行中的服务做只读冒烟
```

## 迁移旧数据

控制面启动时 `store.init()` 后调 `store.import_legacy()`：**只在库里还没有项目时**，
从 `$LUME_DATA/store.json` + `$LUME_DATA/kb.json`（或 `CICD_LEGACY_STORE` 指定的路径）
一次性导入。实测用真实历史数据（3.3MB）导入：

```
legacy import: {"imported":true,"projects":6,"runs":200,"deployments":169,"kb":0}
```

迁移后 cicdkit 的 `data/` 目录只剩存档价值。真实项目里两个必须显式处理的点：

- 有一个迁移项目顶层 deploy 是 kubectl 系，原来依赖 cicdkit 容器里的 `CICD_DEFAULT_KUBECONFIG`。
  控制面**强制要求 kubeconfig 可解析**（顺序：`deploy.kubeconfig` → `KUBECONFIG` →
  `CICD_DEFAULT_KUBECONFIG`），三者皆空会明确报「缺少 kubeconfig」而不是跑到一半失败。
- SSH 私钥路径来自旧配置（`/app/data/ssh_*_key`），迁到新部署形态时要改成实际挂载路径。

## 环境变量

### 控制面

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `LUME_DATA` | `./.data` | 数据目录：`store.db` + `logs/` + `logs-archive/`（归档的运行日志） |
| `RUNNER_BASE` | `http://127.0.0.1:8899` | runner 地址 |
| `RUNNER_AUTH` | 空 | runner 令牌，compose 里是**必填**（`make docker` 自动生成 `.data/runner.token`）；**不能**叫 `RUNNER_TOKEN`（Lume `env()` 屏蔽含 TOKEN 的名字） |
| `RUNNER_AUTH_FILE` | 空 | 从文件读令牌，优先于 `RUNNER_AUTH` |
| `CICD_WORK_DIR` | `$PWD` | 运行的工作目录（也是 `build.context` 的基准）。runner 只接受绝对路径，没配时回落到进程的 `$PWD` |
| `CICD_FS_ROOTS` | 空 | 目录浏览允许根（冒号分隔），越界 403 |
| `CICD_DEFAULT_KUBECONFIG` | 空 | kubectl/helm 部署的兜底 kubeconfig |
| `CICD_SSH_*` | 空 | target 没配某个 SSH 部署字段时用这里兜底，后缀就是字段名：`USER` / `PORT` / `KEY_PATH` / `CONTAINER` / `CONTAINER_PORT` / `PROBE_PORT` / `RUN_ARGS` / `COMMAND` |
| `CICD_DEPLOY_APPROVAL` | `off` | `off` / `approve`（需 `human_admin`）/ `execute`（需 `agent_operator`） |
| `CICD_LEGACY_STORE` | 空 | 导入时改用这个 store.json |
| `CICD_RUN_KEEP` | `300` | 运行历史保留条数；超出的**归档**（不删除），可用 `make restore ID=...` 恢复 |
| `CICD_ARCHIVE_KEEP` | `1000` | 归档保留条数；超出的最老归档连日志一起清掉（每次归档后裁剪） |
| `CICD_ACCOUNTS_ENFORCE` | compose 默认 `1` | 开启身份绑定：角色来自 Basic Auth 用户对应的 `accounts.json`，账号表读不到/用户未登记一律拒绝 |
| `CICD_ACCOUNTS_FILE` | `data/accounts.json` | 账号表路径；compose 里挂到 `/auth/accounts.json`，`make auth` 首次生成 |
| `CICD_ACCESS_RESOURCES_FILE` | `data/access-resources.json` | 资源/动作白名单；compose 里挂到 `/auth/resources.json`，`make auth` 首次生成 |
| `CICD_AUDIT_KEEP` | `5000` | 授权审计保留条数，最少 100；每次写入后裁掉最旧记录 |
| `CICD_ENV_AUDIT_KEEP` | `5000` | 云环境动作审计保留条数；`submitted` 记录不参与裁剪 |
| `CICD_A2A_TASK_KEEP` | `1000` | A2A 任务保留条数，最少 10；只裁终态任务，排队中的不删 |
| `CICD_RELEASE_KEEP` | `200` | 整体发布链路保留条数，最少 10；只裁 `success` / `failed` / `canceled` 终态，排队/执行中的不删 |
| `CICD_ROLE_MAP` | 空 | 旧的口令绑定方式：`human_admin=口令;agent_operator=口令`；身份绑定开启时不生效 |
| `CICD_HOOK_KEY` | 空 | webhook 共享密钥；为空时 `POST /api/webhook/:id` 一律 503（默认关闭） |
| `CICDKIT_PEER_SHARED` | 空 | peer 面共享密钥（与上游 `CICDKIT_PEER_*` 同一套命名，可与旧节点互通）。为空且没配 ROOT 时整面 fail-closed 关闭 |
| `CICDKIT_PEER_ROOT` | 空 | 派生密钥的根：`peer_key(node)=HMAC-SHA256(ROOT,"peer:"+node)`，**优先于** SHARED |
| `CICDKIT_PEER_REGISTRY` | `<LUME_DATA>/peers-identity.json` | 允许的节点清单 `{"peers":[...]}`；文件缺失时回落到 `CICDKIT_PEER_PEERS` |
| `CICDKIT_PEER_PEERS` | 空 | 逗号分隔的节点名，作为注册表兜底（首次部署还没生成注册表时用） |
| `CICDKIT_PEER_NAME` | `cicdkit-lume` | 本节点名（出站签名用；入站时对方按这个名字查密钥） |
| `CICDKIT_PEER_SKEW` | `120` | 时间窗（秒），超出即 401 |
| `CICDKIT_A2A_PUBLIC_URL` | 空 | Agent Card 里对外公告的地址。**Lume 读不到请求头（也就读不到 Host）**，不配就只能拼 `http://127.0.0.1:<LUME_PORT>` |
| `LUME_BIND` / `LUME_PORT` | `127.0.0.1` / `8096` | 监听地址 |
| `CICDKIT_BASIC_USER` / `CICDKIT_BASIC_PASS` | `cicd` / 空 | Basic Auth 的用户名与口令（写在 `.env`，`make auth` 读取并生成派生文件）。它会同时保护 `/api/*` 与 `/metrics/cicdkit`：Prometheus 必须配 `basic_auth`（监控侧已配好） |
| `CICDKIT_APPROVER_USER` / `CICDKIT_APPROVER_PASS` | 空 | 可选独立终审 Basic Auth 账号；配置后 `make auth` 会把它写进 `htpasswd` 和 `accounts.json`（`human_admin`）。生产发布要求审批人 ≠ 发起人，单账号部署需要这个账号来推进 |
| `CICD_DEFAULT_ROLE` | `agent_operator` | 顶栏默认业务角色；`human_admin` 可让单人 `cicd` 账号首次打开就具备生成脚手架/改配置权限。只影响默认值，用户仍可在顶栏切换 |

### runner

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `RUNNER_BIND` | `127.0.0.1:8899` | 监听地址（容器里是 `0.0.0.0:8899`） |
| `RUNNER_LOG_DIR` | `./logs` | 日志目录，**必须与控制面的 `LUME_DATA/logs` 同一个目录** |
| `RUNNER_AUTH` / `RUNNER_AUTH_FILE` | 空 | 令牌，所有端点（含 `/healthz`）都要带 `X-Runner-Token` |
| `RUNNER_ALLOW` | `docker,kubectl,ssh,helm,git,scp,sudo` | argv[0] 白名单 |
| `RUNNER_MAX_JOBS` | `4` | 并发 job 上限 |
| `RUNNER_LOG_MAX_BYTES` | `16769024`（16 MiB − 8 KiB） | 单个 job 日志文件的封顶大小。到顶后停写并追加一行 `[log capped at ...]`，**不会**让构建失败 |

## 执行模型

1. 前端触发动作 → 控制面按项目配置生成 argv 计划（`src/exec.lume`）。
2. 计划整体 `POST` 给 runner（`{name, steps[], timeout_s, work_dir}`），runner 逐条执行，
   每条 step 的 stdout/stderr 追加进 `<RUNNER_LOG_DIR>/<job_id>.log`。
3. 前端每 1.5s 轮询 `GET /api/runs/:id/log?from=<字节偏移>`，增量拿日志；同一请求顺手把
   runner 的 `GET /jobs/:id` 状态同步回来（done→success、failed→failed、canceled→canceled）。
4. 只有成功后控制面才写 `deployments` 和项目的 `last_deploy`。

**没有后台线程**：Lume DSL 跑不了常驻调度器，所以「同步」由前端轮询顺手驱动。代价是
没人看页面时状态不会自己推进；换来的是控制面完全无状态机、重启只读库。runner 重启丢
job 时，控制面把该运行标成 `interrupted`，不会误判成 failed。

### 与 cicdkit 执行面的有意差异

- `local-k3s` 导入改成 `docker save -o <tar>` → `k3s ctr images import <tar>` → `rm -f <tar>`：
  runner 不解释 shell，不吃管道。`-` 参数相应换成 tar 路径。
- helm `--set` 顺序：`helm_values` 先、镜像键后（原实现相反，镜像键会被自定义值覆盖）。
- 放弃 `tag_strategy=git-sha`，统一时间戳 tag（runner 侧不引入 git 参数注入面）。
- ssh 传输是 `save → scp → rm → ssh + load` 四步，替代原来的流式管道 + 远端磁盘预检。

## API

全部同源，浏览器无需 Token：

| 端点 | 说明 |
| --- | --- |
| `GET /api/version` | 控制面版本 |
| `GET /metrics/cicdkit`（别名 `/api/metrics`） | Prometheus 文本指标；`/metrics` 被 lume 框架占用，抓取路径要指这里 |
| `GET /api/health` | 本进程健康 + `runner_ok`（runner 掉线不拖垮容器探针） |
| `GET /api/meta` | 审批闸门策略（模式、审批链、角色表） |
| `GET /api/overview` | 首屏聚合：计数、运行中/失败数、最近记录、`connected` |
| `GET /api/projects` | 项目列表（`?q=&limit=&offset=`） |
| `POST /api/projects` | 新建项目（需 `?role=human_admin`） |
| `POST /api/projects/scan` | 扫描候选目录（有 Dockerfile 或 deploy/k8s/chart/） |
| `GET/PUT /api/projects/:id` | 详情 / 保存（PUT 需 `?role=human_admin`，掩码字段不回写） |
| `DELETE /api/projects/:id` | 删除项目（需 `?role=human_admin`） |
| `GET/POST /api/projects/:id/generate` | 补 `Dockerfile` / k8s 清单；GET = 只出方案，POST 带 `?apply=1` 才落盘（需 `?role=human_admin`） |
| `GET /api/projects/:id/visits` | 线上访客统计：默认域名取自 target `note` 的「公网域名 …」、PIN 取自项目或 target 的 `*_VISIT_PIN=`；也可在项目配置里用 `visits`（url/path/auth/format）接老站点的非标准接口。未配置 → `configured:false`，站点挂了 → `online:false`。控制台「访客」页把所有已配置站点聚到一页（总访问/今日/UV/近 7 天/最近访客），需要 `human_admin` |
| `POST /api/projects/:id/:action` | `build` / `pipeline` / `validate` / `probe`（`validate` / `probe` 也支持 GET） |
| `POST /api/webhook/:id` | 外部 CI 触发流水线；body 的 `secret` 对 `CICD_HOOK_KEY`（`?secret=` 仅兼容旧调用），不受角色闸门 |
| `POST /api/agent/query` | Agent/Text2SQL：自然语言 → 受限单表 SELECT，只查 `agent_projects` / `agent_runs` / `agent_deployments`，强制 `LIMIT ≤ 100`，不写库；返回 SQL、表格和一句 AI 结论摘要（需任意合法角色，每分钟最多 5 次） |
| `GET /api/projects/:id/deploy-versions` | 发布版本列表（同目标去重、时间倒序），给回滚下拉用 |
| `POST /api/projects/:id/rollback` | 回滚：不传 body = 上一版；带 `image_ref` = 回滚到指定历史版本（只认该项目发布过的镜像）；生产 SSH 目标同样必须带 `port`。受发布闸门保护，`trigger=rollback` |
| `POST /api/projects/:id/deploy` | **发布**，受审批闸门保护；body 可带 `target` / `method` / `port` / `image_ref`（生产 SSH 目标必须带 `port`）。`transfer=false` 表示镜像已在远端：跳过 `save`/`scp` 只重建容器（远端缺该镜像时脚本会拦下并保留旧容器）；不传则沿用配置的 `ssh_transfer` |
| `GET /api/projects/:id/release-plan` | 整体发布计划：构建 + 本地 / 测试 / 生产槽位，未配置的环境保留 `missing` 并给出 warning |
| `GET /api/projects/:id/releases` | 项目的整体发布历史（`?limit=`，默认 20） |
| `POST /api/projects/:id/release` | 启动整体发布链路；body 可带 `auto`（默认 `true`）、`image_ref`（跳过构建）、`ports`、`confirm_prod`（首段即生产时必填） |
| `GET /api/releases/:id` | 链路状态；`auto=true` 时这一步会同步运行并自动启动下一个非生产阶段 |
| `POST /api/releases/:id/advance` | 推进到下一阶段；目标为生产时 body 必须 `confirm_prod=true`，并叠加 `deploy-prod`（`human_admin`）门禁 |
| `POST /api/releases/:id/cancel` | 取消链路；只取消当前运行，不误伤已完成的阶段 |
| `GET /api/runs`、`GET /api/runs/:id` | 运行列表 / 详情 |
| `GET /api/runs/:id/log` | 增量日志尾（`?from=` 字节偏移） |
| `POST /api/runs/:id/cancel` | 取消（转给 runner） |
| `GET /api/runs/archive` | 归档列表（被 `CICD_RUN_KEEP` 收走的运行，含日志大小） |
| `POST /api/runs/:id/restore` | 从归档恢复运行 + 日志（需 `?role=human_admin`） |
| `DELETE /api/runs` | 清空运行记录（需 `?role=human_admin`） |
| `GET /api/deployments`、`DELETE /api/deployments` | 部署历史 / 清空 |
| `GET /api/deployments/:id` | 单条部署记录（含 `run_id`、`probe` 结果；发布成功后控制面按 `probe.url` 探一次，记 `ok`/`fail`/`err`/`skip`） |
| `POST /api/deployments/:id/diagnose` | 对该部署对应的运行做 AI 诊断（运行已裁掉 → 404） |
| `GET /api/environments` | 云环境聚合：按 `ssh_host` 汇总项目 / target / 最近部署，只读 |
| `POST /api/environments/:host/snapshot` | 对已配置主机提交固定只读快照（`docker ps` + `k3s kubectl get nodes/pods/svc/deploy,sts`；Helm 目标再由 runner 附 `helm list -A`），需任意合法角色；不接受自由命令 |
| `GET /api/environments/snapshot/:job` | 读取快照 job 状态与日志，供前端轮询 |
| `POST /api/environments/:host/actions` | 受控动作：`helm-history` / `docker-logs` 需任意合法角色；`rollout-restart` / `docker-restart` 需 `human_admin`。请求只传 `project_id` / `target` / `action`，命令由后端从 target 配置拼装 |
| `GET /api/environments/actions` | 云环境动作审计（`?host=&since=&until=&limit=`），记录动作、角色、job_id、提交状态 |
| `GET /api/audit/access` | 授权判定审计（`?user=&resource=&since=&until=&limit=`），记录每次闸门放行/拒绝 |
| `GET /api/config/llm`、`PUT`、`POST /api/config/llm/test` | LLM 配置（掩码）/ 保存 / 连通性测试 |
| `POST /api/runs/:id/diagnose`、`POST /api/runs/:id/diagnosis/adopt` | AI 诊断（需任意合法角色，全局每分钟最多 3 次；同 run 命中缓存不计费）/ 采纳入知识库 |
| `GET /api/kb`、`POST /api/kb`、`DELETE /api/kb/:id` | 知识库 |
| `GET /api/fs/roots`、`GET /api/fs/list` | 目录浏览（控制面先做前缀校验，再由 runner `EvalSymlinks` 后比根，软链接逃逸会被隐藏） |
| `GET /api/config/ssh-defaults` | SSH 兜底配置（前端表单预填） |
| `GET /.well-known/agent-card.json` | A2A Agent Card（公开发现，列 5 个只读能力） |
| `POST /a2a` | A2A JSON-RPC：`message/send`、`tasks/get`、`tasks/cancel` |
| `GET /peer/health`、`GET /peer/tools` | peer 签名面（HMAC，`?node=&ts=&nonce=&sig=`） |
| `POST /peer/invoke`、`POST /peer/relay` | 带参调用只读能力；relay 已退役（410） |

### 整体发布链路

`POST /api/projects/:id/release` 把一次发布拆成四个阶段，而不是在一个 runner job 里串所有命令：

```text
build（本地 Docker 构建/推送，产出 image_ref）
  → local（本地 Docker / k3s，可选）
  → test（测试环境，默认 8080）
  → prod（生产环境，必须人工确认 + 宿主端口）
```

- 每个阶段是独立 run，失败只停在当前阶段；后续阶段复用同一个 `image_ref`，不重复构建。
- `auto=true` 时构建/本地/测试成功后自动推进；**生产阶段永远停在 `ready`**，等 `advance` 带 `confirm_prod=true`。
- `auto=false` 时每段都需要手动 `advance`。
- 计划优先按 `environment` 标记识别环境；没标时按目标名里的环境语义词兜底（测试/staging → 测试，生产/线上/正式/prod/prd → 生产）。`local-k3s`、名称含「本地/local」、`environment: "local"` 或没有 `ssh_host` 的 kubectl/helm 目标识别为本地。
- 每个环境默认取一个目标（优先 `primary_target`，否则取第一个）。项目可用 `release_chain: ["目标A", "目标B"]` 显式指定顺序；显式链路不自动补本地/测试/生产槽位。
- 当前仓库里的项目数据大多没有本地 target，计划会保留「本地阶段未配置，将跳过」的 warning，实际从构建直接进测试阶段。
- 构建平台：显式 `build.platforms` 优先；否则只要链路里出现 SSH 远端目标，就默认 `linux/amd64`。顶层 deploy 是本地 k3s、targets 里带远端 SSH 目标时，不能沿用本机 arm64 构建。
- 构建前置门禁：`build.pre_steps` 是一组 `{label, argv, timeout_s?, cwd?, env?}` 命令，插在 docker build 之前执行。任一步非 0 退出即整次 job failed、build 不执行，项目因此能把自检做成硬门禁（lume-blog 用它跑 `make pre-publish`：隐私扫描 + llms.txt 漂移检查）。`argv` 必须非空，`label` 缺省回落到 `pre_steps[i]`，`timeout_s` 缺省 300。
- SSH 镜像传输：`ssh_transfer=true` 时本地 tar 使用固定路径并覆盖，远端 `docker load` 后在同一条 SSH 脚本里删除；runner 不需要放行 `rm`。
- 状态由 `GET /api/releases/:id` 驱动同步：页面每 1.5 秒轮询一次；没有后台线程，页面关掉后链路会停在当前阶段，下次打开再继续。
- 链路记录落在 `releases` 表，保留条数由 `CICD_RELEASE_KEEP` 控制，只裁终态。

前端项目卡片新增「整体发布」入口和链路状态条；弹窗内展示阶段、端口、生产确认和实时日志入口。

### 发布环境与端口

发布目标可以显式标 `environment: "test" | "prod"`；没标时按目标名里的环境语义词推断（规则见上）。两者都不命中的目标保持“未知”，生产目标务必写显式标记，不要靠名字猜。

- 测试目标：`ssh_probe_port` 统一取 `8080`（配置里的旧 `8081/8082` 不再沿用）；发布时仍可显式覆盖。
- 生产目标：配置里的 `ssh_probe_port` 不作为默认值，`POST /api/projects/:id/deploy`（以及 `pipeline` / `rollback` / webhook）必须传 `port`，否则 400。
- `ssh_container_port` 是应用容器内监听端口，不属于发布时选择项。
- 测试环境 `8080` 是独占槽位：SSH Docker 发布前会清掉 publish 8080 的旧容器；k3s Helm 发布前会经 SSH 清掉旧容器并删除所有以 8080 暴露的 K8s Service，保证最新发布的应用拿到 8080。代价是先清后发，新发布失败时旧应用不会自动恢复。
- Helm 测试目标需要同时配 `ssh_host` / `ssh_user`，用于经 SSH 释放 8080 上的旧占用。

当 k3s 的 API 6443 不对外（有些云主机的安全组不放行）时，compose 里的 `k3s-tunnel` 用 SSH
把远端 6443 转到内网 `k3s-tunnel:16443`，runner 的 `kubectl` / `helm` 通过
`data-docker/kubeconfig-<env>-k3s.yaml` 访问。该 kubeconfig 的 `server` 写
`https://k3s-tunnel:16443`，并带 `tls-server-name: 127.0.0.1` 过 k3s 自签证书校验；
隧道对端主机与私钥由 `.env` 的 `K3S_TUNNEL_SSH_HOST` / `K3S_TUNNEL_SSH_KEY` 指定。
远端主机上的 containerd 还要配好 Docker Hub 镜像（`docker.m.daocloud.io`、
`docker.1ms.run`），否则 `rancher/mirrored-pause` 拉不下来，Pod 会卡在
`ContainerCreating`。

前端「云环境」页以只读为主：按 `ssh_host` 把项目、target、最近一次发布聚到一起；
「只读快照」会对该主机提交一个固定命令的 runner job，展示 `docker ps` 和
`k3s kubectl get nodes/pods/svc/deploy,sts`；如果目标是 Helm 方式，runner 还会用
自己的 `helm` + target 的 kubeconfig 跑一次 `helm list -A`（经 k3s-tunnel 访问集群，
不依赖宿主机装 helm）。不写 runs 表，也不开放交互式 shell。

页面上每个项目还有受控动作：Helm 目标可看 `helm history`、做 `rollout restart`；
SSH Docker 目标可看 `docker logs --tail 200`、重启容器。只读动作任意合法角色可用，
两个重启动作要求 `human_admin`，前端点击后会打开动作弹窗并直接提交执行，
弹窗负责展示目标上下文、权限门禁、实时输出和最终状态。动作参数只来自 target 配置
（`release_name` / `namespace` / `kubeconfig` / `ssh_container`），请求体只选
`project_id` / `target` / `action`，不接受自由命令；提交记录写入 `env_actions` 表，
页面上展示最近 5 条审计；任务结束后会把 runner 的 `done/failed/canceled` 回写成
`success/failed/canceled`，避免审计一直停在“已提交”。
快照只允许项目里已经配置过的 `ssh_host`；命令写死在 `src/exec.lume` 的
`env_snapshot_script()`，前端没有输入框。新增动作应继续走预置动作 + runner + 审计，
而不是任意 shell。

```bash
curl -u "cicd:$CICDKIT_BASIC_PASS" -X POST \
  'http://127.0.0.1:18107/api/projects/demo-project/deploy?role=human_admin' \
  -H 'content-type: application/json' \
  -d '{"target":"prod-host","port":"8097"}'
```

前端「发布 / 流水线」按钮会弹出目标与端口确认框；生产目标端口为空时不能提交。

## 身份、角色与资源表

角色参考 内部那篇“身份与授权分离”笔记 的「身份与授权分离」：Basic Auth 用户是身份，
`/auth/accounts.json` 是该用户在本地的角色授权。compose 默认
`CICD_ACCOUNTS_ENFORCE=1`，`make auth` 会为当前 `CICDKIT_BASIC_USER` 生成主账号；如果配了
`CICDKIT_APPROVER_USER`，还会追加一个只有 `human_admin` 的独立终审账号：

```json
{"accounts":{"cicd":{"roles":["agent_operator","human_admin"],"title":"Basic Auth user"}}}
```

之后 `?role=` 只能从该账号 `roles` 里选，选未授予的角色不会提权；账号表读不到、
用户未登记、没有角色都按 fail-closed 拒绝。审计里的 `actor` 会写成
`cicd (human_admin)`，能回答“谁点的”。本地无认证开发可以显式关掉
`CICD_ACCOUNTS_ENFORCE=0`，回到旧的 `?role=` 模式；`CICD_ROLE_MAP` 仅作为旧部署的
兼容路径保留。

授权已经从“路由里写死角色”收到一张资源表：`/auth/resources.json` 登记
`资源 → 可用动作 + 最低角色`，路由只调用 `access.decide(user, resource, action)`。
`make auth` 首次从 `scripts/resources.default.json` 生成；默认表带
`defaults_version`，升级时只补缺失资源，不覆盖手工改过的条目。版本追平后不再
自动补，管理员删掉的默认资源不会在下次 `make auth` 时被重新加回来。

当前默认表：

| 资源 | 动作 | 最低角色 |
|---|---|---|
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

只读数据接口也纳入资源表：项目、运行、部署、知识库、LLM 掩码配置、云环境、
云环境动作审计和授权审计都按 `*-read` 资源判定。访客统计可能含访客 IP / 地域，
单独登记为 `project-visits`，只允许 `human_admin`。身份绑定开启时默认拒绝；
旧 `?role=` 模式保持“Basic Auth 登录即可读”，避免迁移期把只读页一次性锁死。

发布仍保留 `CICD_DEPLOY_APPROVAL` 的审批链，资源表只是先拦掉没有发布资格的身份；
`off` 模式下也不会再出现“不带角色就能发布”。资源表读不到、资源或动作未登记、
角色低于 `min_role` 都拒绝。加新动作先改 `scripts/resources.default.json`，再在
路由里写清 resource/action，不再在路由里加角色分支。

每次闸门判定还会写一条 `access_events` 审计：用户、角色、资源、动作、放行/拒绝、
拒绝原因。运行日志和云环境快照属于 1.5 秒级轮询，只记录拒绝，不记每次放行，
避免短时间把审计保留窗口冲掉。它和 `env_actions` 分工不同——`access_events` 记“谁被允许/拒绝做这件事”，
`env_actions` 记“云环境动作最后跑成没跑成”。页面新增「审计」页，分「授权判定」「云环境动作」两个视图：前者可按用户或资源过滤，
后者按主机过滤；都支持时间范围（`since` / `until`，Unix 秒）和把当前结果导出为 JSON。
审计默认保留 5000 条（`CICD_AUDIT_KEEP`，最少 100），每次写入后自动裁掉最旧的
记录，避免长期运行把 SQLite 撑大。云环境动作审计另有 `CICD_ENV_AUDIT_KEEP`，
只裁终态记录；`submitted` 可能还有 runner job 在跑，必须保留到终态回写完成。

凭据派生文件落在 `~/.config/cicdkit-lume`（`htpasswd`、`username`、`prometheus.pass`、
`health-header`、`accounts.json`、`resources.json`）。浏览器首次访问会弹 Basic 认证框；curl/脚本
要带 `-u "<用户名>:<口令>"`。容器健康检查与 Prometheus 抓取都用同一份派生文件，改 `.env`
后重跑 `make docker` 即可。
- **Basic Auth 账号 = 业务身份**：`cicd` 通过身份认证后，角色来自 `/auth/accounts.json` 的
  `roles`；顶栏只显示该账号被授予的角色。`CICD_DEFAULT_ROLE` 只是首次加载时选哪个默认角色。
- 指标在 `/metrics/cicdkit`：`/metrics` 被 lume 的 agent-httpd 硬编码占用，脚本层改不了。
- 直方图只统计改版后跑过的运行：runner 新加了 `started_ts`/`ended_ts`，旧记录没有。
- 身份边界是 `HTPASSWD_FILE` + 角色口令：Lume 读不到请求头，实现不了上游的 `X-API-Token`。
- 并行期监控：`cicdkit-lume` 已加入 内部监控栈的 `cicd-monitor` 网络，Prometheus 里有独立 job `cicdkit-lume` 抓 `/metrics/cicdkit`；正式切换步骤见 `docs/PARITY.md` 的「监控接入」。

## 发布审批闸门

`src/guard.lume` import `vendor/lume-core/lib/approval.lume`，用**职责分离**模型：

| 角色 | 动作 |
| --- | --- |
| `agent_operator` | `execute`（构建/流水线） |
| `agent_reviewer` / `agent_reviewer_second` | 一审 / 二审 |
| `human_admin` | `approve`（发布、改配置、清数据、改项目） |

生产目标有三层闸门，缺一不可：

- 整体发布链路：生产阶段必须 `human_admin` + `confirm_prod=true`，并且**审批人不能是发起人**（按 Basic Auth 用户名判定）。单账号部署会被明确拒绝，需要第二个 `human_admin` 账号来推进。
- 单目标发布 / 回滚：目标解析为 `prod` 时同样要求 `human_admin` + `confirm_prod=true`，资源表记 `deploy-prod` 授权审计；`CICD_DEPLOY_APPROVAL=off` 也不会跳过这一层。
- webhook：机器入口不能确认生产，目标为 `prod` 直接 403；生产只能走整体发布或单目标人工确认。

生产目标建议显式标 `targets[].environment=prod`；未标时按名称兜底识别（生产/线上/正式/prod/prd 视为生产，测试/staging 视为测试）。两套都不命中的目标会被当作未知环境，不会自动套生产闸门，新增生产目标务必写显式标记。

## 脱敏

两条链路都必须挡住明文密钥：

- **写入侧**：`PUT` 项目/LLM 时前端回传 `********` 表示「保持不变」，`merge_secrets`
  保证库里存的还是旧值。
- **读出侧**：`GET` 永远不回传明文。运行日志、云环境动作输出（`docker logs` /
  `helm history`）和诊断提示词都过 `mask_log()`（`SECRET_RE` / `KEY_RE` /
  `BEARER_RE`），因为构建参数里本来就有 `--build-arg LLM_API_KEY=...`、
  `-e *_VISIT_PIN=...` 这类真值。项目详情还会对 `build.build_args` 与
  `ssh_run_args` 里的密钥键逐个掩码；`secret:<名字>` 引用保持可读，PUT 回填时
  自动还原。控制面读旧日志时仍会 mask；runner 新写入的日志在落盘前就会脱敏。
- **LLM Key 不再落 `store.db`**：`settings.llm` 只保存 `api_key_ref`，真实值在
  `.data/secrets/llm_api_key`（0600）。老库首次读取会自动迁移，备份 `store.db`
  不会再带出 LLM Key。
- **runner 写入侧**：日志按行过 `redactLog()`（KEY=VALUE、`sk-`、Bearer、
  `?secret=`、`sshpass -p` 等），`$` 命令行和 `GET /jobs/:id` 返回的 step argv
  也走同一套掩码；密钥即使出现在 stdout，也不会原样落盘。
- **基础设施元数据按角色**：`ssh_host` / `ssh_user` / 发布阶段的 `host` /
  部署记录的 `cluster` 对 `agent_operator` 返回 `********`；
  `human_admin` / `agent_reviewer` / `agent_reviewer_second` 看原件。项目列表、
  项目详情、总览、发布计划/详情、部署记录都走这层；PUT 时掩码会从库里回填，
  不会把 `********` 存成真实 host。

### 切换前体检与路径重映射

迁移过来的项目里有一批「cicdkit 容器视角」的绝对路径，宿主机 runner 跑之前必须换成本机
真实路径，否则第一步就失败：

```bash
make preflight     # 体检：build.context / Dockerfile / kubeconfig / ssh key 是否真实存在
make remap         # 干跑：按 PATH_MAP 打印「旧路径 → 新路径（存在/不存在）」
make remap-apply   # 先备份 store.db 再落库
```

`PATH_MAP` 是「旧前缀:新前缀」的逗号分隔列表，例如本机迁移（把 `<workspace-root>` 换成你自己的工作区根目录）：

```bash
PATH_MAP="/app/data:$PWD/../cicdkit/data-docker,/workspace:$HOME/<workspace-root>/work" \
  LUME_DATA=./.data APPLY=1 ./vendor/lume/bin/lume scripts/remap_paths.lume
```

- 只按前缀替换，不看字段名，所以 `helm_values`、`run_args` 里出现的路径也会一起修。
- 目录存在性判定走父目录条目比对（`read_file(目录)` 给 null、`files(不存在的目录)` 给 `[]`，
  两个内建都不能直接当判据）。
- kubectl/helm/local-k3s 的 kubeconfig 为空时，用 `CICD_DEFAULT_KUBECONFIG` 兜底即可
  （preflight 会读这个 env）；不需要把私钥/kubeconfig 路径写死进项目。

### 清洗历史明文密钥

真实历史数据里 `build.build_args`（map 或被拼成 `--build-arg K=V`）与 `ssh_run_args`
存着 LLM Key 和 `*_VISIT_PIN`。读出口已经挡住，但库里仍是明文，任何能读 `store.db`
或其备份的人都拿得到。两步处理：

```bash
make sanitize          # 干跑：只列「哪个项目的哪个字段命中」，不打印明文
make sanitize-apply    # 先备份 store.db 再写库
```

- 判定逻辑在 `redact.mask_values()`（store_test 里有断言）：字符串形态走 `mask_log()`，
  map 形态（`build_args: {LLM_API_KEY: "sk-..."}`）整值换成 `********`，不留 `sk-********` 残形；
  `secret:` 引用会跳过，不会被二次掩码。
- 历史运行/部署的 json 里存着当初执行过的命令行，也会按字符串级脱敏（报告里单列 `history:`）。
- 幂等：清洗完再跑一次全部 `clean`。
- **是有损操作**：这些参数会变成掩码 `********`，依赖它们注入密钥的构建会失效。
  修法见下一节：`make migrate-args-apply` 把掩码改成 `secret:<名字>` 引用，值放
  `.data/secrets/`，构建照旧、日志里不再出现密钥。

### 构建参数里的密钥（`secret:<名字>`）

清洗把 `build_args` 里的密钥换成了 `********`，值没了构建就跑不起来。现在改成**引用**：

```bash
make migrate-args        # 干跑：列出 ******** → secret:<名字> 的映射
make migrate-args-apply  # 落库（先备份 store.db）
make secret NAME=lume_crm_llm_api_key VALUE=sk-...   # 真实值只写进 .data/secrets/<名字>（0600）
```

- 引用写法：`build_args` 的某个值写成 `secret:<名字>`，对应 `<LUME_DATA>/secrets/<名字>`（一行）。
- 解析在 `src/secrets.lume`，翻译发生在 `exec.build_steps`：命令行只留 `--build-arg LLM_API_KEY`（不带 `=值`），值进 step 的 `env`，docker 会从进程环境读——所以**argv、日志、`ps` 输出里都没有密钥**（runner 只打印 argv，不打印 env）。
- 为什么不用控制面环境变量：Lume 的 `env()` 把名字里含 `API_KEY / TOKEN / SECRET / PASSWORD / CREDENTIAL` 的变量屏蔽成 `null`，而构建参数恰好最爱叫 `*_API_KEY`，走环境变量根本读不到。
- 文件缺失时**不降级成空值**，直接拒绝构建并指出该建哪个文件：`构建参数 LLM_API_KEY：缺少密钥文件 ./.data/secrets/lume_crm_llm_api_key`。
- 实测（真容器对）：Dockerfile 里 `ARG LLM_API_KEY` + `RUN test -n "$LLM_API_KEY"` 能拿到值、
  构建成功，而整份日志里搜不到密钥值，命令行只留 `--build-arg LLM_API_KEY`。
- 名字规则 `<项目名净化>_<参数名小写>`，只允许 `[A-Za-z0-9._-]`（它会拼进路径，`/` 与 `..` 一律拒）。
- 文件 `0600` 是宿主机直跑（`make dev` / `make runner`）的默认。走 compose 时控制面是
  uid 10001，读不了宿主机 0600 的文件，会报「密钥文件不可读（权限或容器 uid 不匹配）」——
  此时 `chmod 0644 .data/secrets/*` 再 `chmod 0755 .data/secrets`，或改成用容器自己的卷存密钥。

## A2A 与 peer 面（取代 `internal/a2a`）

两个面并存，与上游 cicdkit 的 `internal/a2a` 同形，能力全部**只读**：
项目总览、最近运行、最近部署、知识库摘要、能力自述。写入原语（触发流水线、删项目、
SSH、registry 操作）一律不进这两面——发布只能走人工审批闸门。

> 可直接运行的调用示例：`make a2a-demo`（读 Agent Card、发查询、按 task id 回查），
> 完整参数与错误码见 [`docs/A2A-USAGE.md`](docs/A2A-USAGE.md)。

- **标准面**：`GET /.well-known/agent-card.json` 公开发现；`POST /a2a` 走 JSON-RPC
  （`message/send` / `tasks/get` / `tasks/cancel`）。任务落 SQLite（`a2a_tasks` 表），
  状态机沿用规范取值（`completed` / `rejected` / `input-required` …）；续跑只允许
  对 `input-required` 的任务补参数，终结态给 `-32004`，处理中给 `-32005`。
  Card 里的 url 来自 `CICDKIT_A2A_PUBLIC_URL`（读不到 Host 头，见环境变量表）。
- **peer 面**：`GET /peer/health` + `GET /peer/tools` + `POST /peer/invoke`
  （`POST /peer/relay` 保留但回 410，上游同样退役）。签名协议与
  `internal/a2a/peer.go` 字节级一致，可直接和 lume-a2a / tsm-hub 互通：

  ```
  sig   = HMAC-SHA256(KEY, node \n ts \n nonce \n scope)
  GET   scope = "GET "  + path_only
  POST  scope = "POST " + path_only + "\n" + body
  derived: KEY = HMAC-SHA256(CICDKIT_PEER_ROOT, "peer:" + node)
  ```

  入站一律走 query（`?node=&ts=&nonce=&sig=`），因为 Lume 的 route handler 读不到
  请求头。时间窗默认 ±120s，签名常量时间比较。**derived 模式不再回退共享密钥**：
  配了 ROOT 就只认派生密钥（否则拿共享密钥签一个能过的串就能绕过整套信任）。

  未配凭据时整面 fail-closed 关闭（返回 200 + `unauthorized:true` + 原因，与上游一致）。

与上游的一处有意差异：`GET /a2a` 上游是 302 到 `/`，Lume 的路由信封发不出 `Location`
头，与其给一个没有 Location 的 302，不如明确回 **405** 并说明「JSON-RPC 走 POST」。

## 外部 CI 触发（webhook）

给 GitLab/Jenkins/CNB 这类外部 CI 留的入口：它们没有飞书身份、也拿不到角色，所以不走角色闸门，靠共享密钥自证。

```bash
export CICD_HOOK_KEY=$(openssl rand -hex 24)   # 不设就是不启用，接口返回 503
curl -u "cicd:$CICDKIT_BASIC_PASS" -X POST "http://127.0.0.1:8096/api/webhook/demo-project" \
  -H 'Content-Type: application/json' \
  -d "{\"secret\":\"$CICD_HOOK_KEY\",\"tag\":\"v1.2.3\",\"method\":\"ssh\",\"target\":\"prod-host\"}"
```

- `/api/*` 仍受 Basic Auth 保护：外部 CI 除了 `CICD_HOOK_KEY`，还要带 Basic Auth 凭据；它不参与角色闸门。
- 只收 `POST`；`id` 缺失 400、项目不存在 404。
- 密钥优先放 body 的 `secret`，不会进代理日志、浏览器历史和 Referer；旧调用仍兼容 `?secret=`，但新接入不要再走 query。Lume 的请求对象不暴露请求头，`X-Webhook-Secret` 没做。
- body 全部可选：`tag`（覆盖自动时间戳 tag，只允许 `[A-Za-z0-9][A-Za-z0-9._-]*`，最长 128，否则 400）、`method`（受同一套白名单约束，非法 400）、`target`（不存在 400）、`port`（生产 SSH 目标必填，否则 400）。
- 成功返回 `202` 和 `run_id` —— 只是**受理**，进度照样去 `/api/runs/:id` 看。
- 触发的是 `pipeline`（构建 + 部署），`trigger` 记为 `webhook`，方便在运行列表里区分人点还是机器点。
- 自测：`scripts/test_gate.sh` 覆盖 503 / 401 / 404 / 400 四条拒绝路径（`CICD_HOOK_KEY=testkey` 起临时实例）。

**建议**：对外暴露时把 webhook 单独走内网或加 `HTPASSWD_FILE`；密钥一旦泄漏，等于把「随时触发发布」的能力给了对方。发布本身仍受 `CICD_DEPLOY_APPROVAL` 约束吗？——**不受**：webhook 走 `jobs.start(..., "pipeline")` 与人工点「流水线」同一条路径，闸门只管 `/deploy`。需要更严时把 `method` 不传、只让它构建。

## 脚手架生成

`/api/projects/:id/generate` 补两样东西：`Dockerfile`（项目里没有才生成）和 k8s 清单（部署方式是 `kubectl-apply` / `local-k3s` 且没有 `manifest_path` 时才生成）。

- 语言靠标记文件识别：`go.mod`→go、`package.json`→node、`requirements.txt`/`pyproject.toml`→python、`pom.xml`→java-maven、`build.gradle`→java-gradle、`Cargo.toml`→rust；都认不出就明确报错，不猜。
- 默认只预览：返回 `dockerfile` / `manifest` 两段 `{path, content}` 和 `config_updates`，一个字都不写。
- `?apply=1` 才落盘，并回写 `build.dockerfile`、`deploy.manifest_path`，顺带补 `deploy.container` 和 `build.image_repo`（空着才补）。
- **已有文件永不覆盖**；所有写入都限制在该项目的 `build.context` 内（`..` 逃逸直接拒绝）。
- 二次调用返回 `needs_any: false`，幂等。

## 自测

```bash
make test     # 存储 77 + 执行计划 75 + 权限 + 生成 26 + A2A 47 + Agent 15 + 发布端口 11 + 整体发布 + 闸门 108 + runner go test
```

- `scripts/store_test.lume`（77）：建库/迁移/掩码合并/时间列/清理，含明文密钥清洗的两种形态。
- `scripts/exec_test.lume`（75）：argv 计划断言（含 ssh 四步、helm set 顺序、kubeconfig 缺失）。
- `scripts/access_test.lume`：身份绑定、资源表、fail-closed、掩码回填。
- `scripts/generate_test.lume`（26）：脚手架生成与幂等。
- `scripts/a2a_test.lume`（47）、`scripts/agent_test.lume`（15）：A2A 状态机与 Text2SQL 白名单。
- `scripts/deploy_port_test.lume`（11）、`scripts/release_test.lume`：端口槽位与整体发布链路。
- `scripts/test_gate.sh`（108）：起临时实例（runner 指向死端口 `127.0.0.1:9`），验证闸门 403、
  本地存储 404、`overview connected:false`、`health runner_ok:false`、建删项目、静态站 200。
  失败时把 `lume.log` / `store.db` / 第二实例日志留在 `/tmp/cicdkit-gate-fail-<ts>/`。

## CI

`.github/workflows/ci.yml` 在 `ubuntu-latest` 上把「语法 → 类型 → 打包 → 整条自测」串成一次构建
（push 到 main、PR、手动触发；同一 ref 的旧运行自动取消，超时 25 分钟），不需要任何 secret：

1. `npm ci` —— `package-lock.json` 已入库，`setup-node` 带 npm 缓存。
2. `make check` —— `lume --check` 遍历入口与所有模块。
3. `make typecheck` —— `tsc -p tsconfig.json`，同时是 `make test` 的前置依赖。
4. `make ui` —— esbuild 打包 `www/app.js`。
5. `make test` —— store / exec / access / generate / a2a / agent / deploy-port / release / gate + runner `go test`。

干净 checkout 没有兄弟目录，`make vendor` 直接拉 release 资产（`LUME_VERSION` /
`LUME_CORE_TAG`）。失败时 `Keep failure evidence` 步骤把 `/tmp/cicdkit-gate-fail-*/*`
作为 `gate-failure-evidence` artifact 上传，不用再去翻 runner 的临时目录。

## Docker

```bash
make docker        # 控制面 + runner 双服务 → http://127.0.0.1:18107
make auth       # 生成 Basic Auth 凭据到 ~/.config/cicdkit-lume（已存在则不动）
make backup     # SQLite 在线备份到 .data/backups/store-<ts>.db，保留 BACKUP_KEEP（默认 14）份
make docker-logs
make docker-down
```

- 控制面端口 **18107**，只发布到 `127.0.0.1`；runner 仅 `expose 8899`，不出宿主机。
- `./.data` 挂成**可写**（SQLite + 日志），`./.data/logs` 同时挂给 runner——
  两者必须指向同一个卷，否则前端永远看到空日志（增量读按字节偏移）。
- 项目目录必须**以相同绝对路径**挂进两个容器，否则 docker daemon 解析 `build.context` 会失败。
  所以 compose 里的 `PROJECTS_ROOT`（宿主项目根，绝对路径）**必填**，`make docker` 会自动带上
  `PROJECTS_ROOT=$(WORK)`；直接 `docker compose up` 会明确报「required variable 缺失」而不是
  悄悄映射到 `/projects`。
- `LEGACY_DATA`（默认 `../cicdkit/data-docker`）按宿主原路径只读挂入：项目配置里的
  `ssh_key_path` / `kubeconfig` 存的就是那个绝对路径，映射到别的目录只会让 SSH 找不到私钥。
  `make docker` 同时把 `CICD_DEFAULT_KUBECONFIG` 指到 `<LEGACY_DATA>/kubeconfig-cicd`。
- `./.data/secrets/*`（`make secret` 写、0600）在 Docker Desktop 下对容器 uid 10001
  仍然可读（宿主 uid 被映射成容器用户），不需要为了容器放宽到 0644。
- lume 二进制从既有镜像取（`LUME_BIN_IMAGE`，默认 `lume-bin:0.14.2`）：
  lume 是静态 C 单二进制，release 包在本机网络下不可达。

## 已知限制与运维提醒

- **角色身份绑定默认开启**：compose 注入 `CICD_ACCOUNTS_ENFORCE=1`，角色只能来自
  Basic Auth 用户对应的账号表；账号表缺失/用户未登记/无角色都 fail-closed。只有显式设
  `CICD_ACCOUNTS_ENFORCE=0` 才回到旧的 `?role=` 自报模式。`CICD_ROLE_MAP` 的 `?pass=` 仍在 query 里，
  只作为旧部署兼容路径，不建议新部署使用；前端只把口令放 `sessionStorage`，不持久化，
  身份模式开启时会主动清掉旧口令。即使如此，query 仍可能进入反向代理访问日志，生产应使用 Basic Auth 身份模式。
  另一个坑：`env()` 会把名字里含 `TOKEN`/`SECRET`/`PASSWORD` 的变量对脚本层脱敏成 `null`，所以这个变量
  只能叫 `CICD_ROLE_MAP`（叫 `CICD_ROLE_TOKENS` 会永远读不到值，看起来像"口令全没生效"）。
- **`patch_run` 是读-改-写，没有事务**（Lume 的 SQL 护栏不开放事务，也没有进程内互斥）。
  已做的是「阶段没变化就不写库」把触发次数压到最低；单人多标签页同时盯同一运行仍有极窄的覆盖窗口。
- **启动对账**：进程启动时把库里 `running` / `queued` 的运行各问一次 runner——job 还在就保持，
  runner 重启后丢表的标 `interrupted`（`jobs.sync` 的既有语义），runner 不可达则维持原状不乱改。
  之前只在前端轮询时才对账，没人看就会留下几天前的「运行中」。
- **发布后探针在控制面进程里发 HTTP**：URL 取项目的 `probe.url`，超时取 `probe.timeout`（默认 6s，上限 15s），
  结果只写进部署记录（`ok`/`fail`/`err`/`skip`），不改变发布结论。控制面跑在容器里，
  配成 `127.0.0.1` 的目标探到的是容器自身，结果只能参考；没有 `probe.url` 的项目记 `skip`。
  https 目标依赖镜像里的 CA：静态 lume 编的是 Debian 的 OpenSSL 默认路径，alpine 上没有，
  所以镜像显式设了 `SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt`（缺了会一律 `TLS handshake failed`）。
  目标被安全组/端口策略挡住时同样记 `err`——那是「控制面探不到」，不是站点挂了。
- **`sql_query` 单次最多回 200 行**：超过会静默截断。`store.run_rows()` / `deployment_rows()` 因此
  强制带 `LIMIT/OFFSET`，指标和历史清洗都按 200 行分页遍历；新增取数时不要再写不带 limit 的全表查询。
- **日志读取走 runner 区间接口**：`GET /jobs/:id/log?from=…&max=…` 每次最多回 256 KiB，控制面优先用它；runner 重启丢了 job 或老运行没有 `job_id` 时，才回落到共享日志目录按整个文件读。
- **日志超过 16 MiB 有双层兜底**：runner 把文件封顶在 `RUNNER_LOG_MAX_BYTES`（默认 16 MiB − 8 KiB）并追加一行封顶标记；
  控制面的 `read_file` 对超限文件是**抛错而非截断**，所以接口侧再用 `try()` 兜住——遇到老 runner 或人为塞进来的超大日志也返回 200，
  带 `truncated` / `log_note`，前端顶部提示，完整日志去看控制面的 `<LUME_DATA>/logs/<run_id>.log`。
- **`write_file` 也有 16 MiB 上限**：控制面侧无法用 DSL 自己生成超大文件（自测里的 17 MiB 日志样本由 Makefile 用 dd 预置）。
  runner 是 Go 写的，写日志不受这条限制，但控制面读回来时仍受 16 MiB 读取上限约束，所以才有上面的封顶。
- **归档按条数保留**：`runs_archive` + `logs-archive/` 受 `CICD_ARCHIVE_KEEP`（默认 1000）约束，
  每次归档后裁剪最老的；`CICD_RUN_KEEP` 管的是活跃运行，两者独立。
  超过 16 MiB 的日志归档不了，`log_archived=false` 且原文件保留在 `logs/` 里。
- **SQLite 用 WAL**：lume 的 SQL 护栏不放行 `PRAGMA`（`sql_write` 只收 DML/`CREATE TABLE`，
  `sql_query` 只收 `SELECT`），所以由容器入口脚本 `entrypoint.sh` 在 lume 打开库之前用
  `sqlite3 store.db 'PRAGMA journal_mode=WAL;'` 切一次；`journal_mode` 是文件头属性，之后连接沿用。
  **备份要带 `.data/store.db-wal` 和 `store.db-shm`**，或者先停容器再拷（WAL 里可能还有未 checkpoint 的提交）。
  入口脚本失败不阻塞启动，会退回 rollback journal。
- **按 IP 限流默认开**（`RATE_LIMIT_RPS=20`）：令牌桶在 POSIX 共享内存里，按对端 IP 计（配了
  `RATE_LIMIT_TRUSTED_PROXIES` 才信 `X-Forwarded-For`）。关了 Basic Auth 仍可设 0 关闭；
  反向代理后一定要配 trusted proxies，否则所有客户端会共用代理那一个桶。
- **慢路径 worker 池可用 `LUME_WORKERS` 调**（默认 8）：每个 worker 是一个 fork 进程，空载常驻约 15~18MB，
  但**峰值不是常数**——每个 worker 有自己的 GC 堆（回收阈值按 16MB 已分配字节计），单请求要处理的数据越大，
  峰值越高。实测教训：旧版 `/metrics/cicdkit` 每次抓取都把 `runs`/`deployments` 全表取回再 JSON 解析
  （2.4MB/次），单 worker 峰值约 100MB，24 个 worker 直接把容器 2g 上限顶穿（1.4~1.58GB，只涨不落，
  只能靠重建容器清空）。现在指标改为 SQL 聚合（见下一条），单 worker 约 20~25MB，8 个 worker 容器实测约 95MB。
  所以**要提 worker 数先算这笔乘数**：预算 ≈ workers × 单 worker 峰值，别只按空载 15MB 算。
  池太小会让两个 150s 的诊断请求堵死 API；内存紧张时下调到 4，代价是并发慢请求的排队。
- **GC 现在有两个旋钮**（`docker-compose.yml` 里已显式给出，默认 `LUME_GC_CEILING=8M`、
  `LUME_GC_REQUEST_BYTES=2M`）：前者是 GC 阈值翻倍的上限（lume 默认 16MB，本服务压到 8MB —— 单 worker
  峰值本来就只有 20MB 量级，没必要让阈值长到 16MB 再一次性清）；后者是**请求边界回收**阈值：某个请求
  攒下的分配超过它就当场 `gc_collect` + `malloc_trim`，不再等全局阈值慢慢翻倍。这条是为 prefork 准备的，
  一个「按数据量分配」的 handler 不会再把每个 worker 的峰值顶起来。两个值都可设 0 关闭（ceiling=0 表示不设上限）。
  同一组验证数据：同一份 `/metrics` 改动下，容器从 95~106MiB 稳定在 60MB 上下，静置 4 分钟只涨 1.7MB（Prometheus 抓取噪声）。
- **worker 池还有一层弹性，`WORKER_MAX_REQUESTS` 是最后一道换代保险**：`LUME_WORKERS=8` 是**常驻**数，
  不是上限——8 个 slot 全被慢请求占住、还有连接在等时，lume 会按需 fork 弹性 worker，总上限是
  `WORKERS_MAX`（本 compose 未设它 → 默认 `2 × LUME_WORKERS = 16`，闲置 30s 自动回收）。所以内存上限
  要按 16 个 worker 估，不是 8。同一段 compose 里显式给了 `WORKER_MAX_REQUESTS=2000`：每个 worker 服务满
  2000 个请求就退出，由 master 换一个全新 COW 子进程接管——池里的 worker 是长活的，进程不退出，堆就只能
  靠 GC 压；换代让内核回收整块内存，代价只有一次 fork。
- **`lume_*` 指标把 worker 内存暴露出来了**：`/metrics/cicdkit` 会带 `lume_rss_bytes`、
  `lume_gc_pending_bytes`、`lume_gc_threshold_bytes`、`lume_gc_ceiling_bytes`、`lume_gc_request_bytes`、
  `lume_gc_collections_total`、`lume_pid`，取自 lume 内建 `vm_stats()`。它们是**进程级随机采样**（prometheus
  抓取落到哪个 worker 就是哪个），所以不要 sum 成"总内存"；每条序列都带 `pid` 标签，
  用 `max by (pid) (lume_rss_bytes)` 找最胖的 worker、用 `count by (pid)` 数活着的 worker，
  别指望 `lume_pid` 数值本身能 join 上别的指标（它只是「本次抓取来自谁」的标记）。
  `lume_gc_pending_bytes` 是请求中途采到的值，会看到固定步长（本服务约 283KB/请求），据此能反推单请求分配量。
  一个必须知道的限制：**一条 TCP 连接固定由一个 worker 服务**，而 Prometheus 会复用连接，
  所以它可能几分钟都只抓到同一个 pid（`count by (pid)` 只看到 1~2 条序列是正常的，不代表
  其它 worker 没数据）。要逐个看就手动 `curl` 几次（每次新连接，pid 会轮转），或者等连接
  因重启/超时断掉。整体内存仍以容器级指标为准，`lume_*` 是单进程的补充信号。
  老二进制没有 `vm_stats`，这段会被 `try()` 跳过而不会 500。
- **`/metrics` 走 SQL 聚合，不做全表 JSON 解析**：状态计数是 `GROUP BY status`，probe 结果是
  `GROUP BY json_extract(json,'$.probe.status')`，阶段耗时是 `json_each(json,'$.stages')` +
  `SUM(CASE WHEN d <= le)` 一次算完所有桶（累计口径，调用方不再累加）。`scripts/metrics_test.lume`
  用一份手工数据把每个数字钉死（37 条断言），`make test` 会跑；改动前后在真实库上输出逐字节一致。
- **SQLite 不能建索引**：DDL 护栏只允许 `CREATE TABLE`，`CREATE INDEX` 被拒。当前 200 来条记录无所谓，
  记录量上百倍增长后列表查询会变慢，到那时得换存储层而不是硬扛。
- **runner 的任务表只在内存里**：重启即丢，控制面会把还在跑的运行标成 `interrupted`（不会再标成 running 干等）。
- **A2A 任务表有保留上限**：每次 `message/send` 都落一条，默认保留 1000 条
  （`CICD_A2A_TASK_KEEP`，最少 10）。只裁 `completed`/`rejected`/`canceled` 等终态，
  `submitted`/`working`/`input-required` 不参与，避免删掉正在排队的任务。任务记录里只有能力名/参数/结果摘要，
  不含日志原文。
- **peer 面不加密**：签名保证不可伪造/篡改，但明文传输；不要经此通道传密码、密钥、证件号。
  防重放只是时间窗级别（同一 nonce 在窗口内重放仍会过）。

## 还没做 / 已知取舍

- A2A 六端点（`/.well-known/agent-card.json`、`/a2a`、`/peer/health|tools|invoke|relay`）
  未移植：它整套建立在 Go 侧的 peer 签名/白名单体系上（`CICDKIT_PEER_*`），Linux
  进程间互调的语义搬进 lume 意义不大。需要 agent 互调时另起一个 lume 侧 peer 面。
- `tag_strategy=git-sha` 已放弃，统一时间戳 tag（webhook 可用 body 的 `tag` 指定）。
- `X-Webhook-Secret` 头不支持，密钥只走 query。
- 生成器只补 Dockerfile 与 k8s 清单两类；nginx/静态站、compose 文件不生成。
- 清空运行不会删日志文件，只清库记录。
- `interrupted` 是新增的运行终态，旧 UI 不认它时按「失败」展示即可。

## 版本

`vendor/.vendor-stamp` 记录二进制版本与库来源。本地兄弟 checkout 存在时用它
（本机最近实测：lume `0.15.3` + lume-core 工作树 `c2fd706`，即 tag `v0.15.1`）；单独 clone
时从 GitHub release 拉 `LUME_VERSION`（默认 `v0.15.3`）/ `LUME_CORE_TAG`（默认 `v0.15.1`）。

注意**镜像 tag 不等于二进制版本**：`lume-bin:0.14.x` 这类 tag 只是本机构建时的标签，
容器里实际跑什么用 `docker exec cicdkit-lume lume --version` 查，别拿 tag 当版本依据。

- `vendor/lume-core/lib/*.lume` **入库**：`src/guard.lume` 按源码路径 import。
- `vendor/lume/bin/lume` **不入库**：平台相关、体积大，首次 clone 后跑一次 `make vendor`。
- `vendor/.vendor-stamp` **不入库**：由 vendor 脚本按本机来源生成。
