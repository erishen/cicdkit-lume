# 与上游 cicdkit 的功能对照

上游 `cicdkit` 现仍在并行运行（用户口径：先并行、不退役）。这份表是把两边的
HTTP 面逐条摊开对齐的结果：**能对齐的都对齐了**，剩下的是框架层面的硬差异或
有意取舍，每条都写了原因，别在排障时把它们当成 bug。

权威来源：上游 `internal/api/server.go`（路由注册表）、`handlers.go`（子资源分发）、
`metrics.go`；本仓 `cicdkit_lume.lume`（路由段）、`src/app_api.lume`。

## 端点对照

| 上游端点 | 本仓 | 状态 | 说明 |
| --- | --- | --- | --- |
| `GET /api/health` | 同路径 | 对齐 | 本仓多带 `runner_ok`/`store_ok`，是超集 |
| `GET /api/version` | 同路径 | 对齐 | 字段形状不同（本仓是静态 `native`），前端只用它显示版本 |
| `GET /metrics` | `GET /metrics/cicdkit`（别名 `/api/metrics`） | **有意差异** | 见下节「/metrics 被框架占用」 |
| `GET/POST /api/projects` | 同路径 | 对齐 | 同为 `?q=&limit=&offset=` |
| `POST /api/projects/scan` | 同路径 | 对齐 | 同受 human_admin 门禁 |
| `GET /api/fs/roots`、`GET /api/fs/list` | 同路径 | 对齐 | 本仓额外用 `CICD_FS_ROOTS` 做前缀校验 |
| `GET/PUT/DELETE /api/projects/:id` | 同路径 | 对齐 | PUT 掩码字段不回写 |
| `POST .../build`、`.../pipeline`、`.../deploy` | 同路径 | 对齐 | deploy 额外有审批闸门 |
| `GET/POST .../validate` | 同路径 | 对齐（载荷不同） | 上游回 `{ok, checks[]}`，本仓回 `{ok, error[], methods, target, deploy_ok}`；前端按本仓形状写 |
| `GET/POST .../probe` | 同路径 | 对齐 | 都直连 HTTP 探测，返回 status_code/headers/body/duration_ms |
| `GET .../visits` | 同路径 | **本轮补齐** | 域名取自 target `note` 的「公网域名 …」，PIN 取自 `*_VISIT_PIN=`；8s 超时；三种形态（未配置/断线/在线）与上游一致 |
| `GET .../generate` | 同路径 | **本轮补齐** | 上游 GET=出方案、POST=落盘；本仓之前只有 POST |
| `GET /api/runs`、`DELETE /api/runs` | 同路径 | 对齐 | 本仓 DELETE 需 human_admin |
| `GET /api/runs/:id`、`.../log`、`.../cancel` | 同路径 | 对齐 | 日志按 `?from=` 字节偏移增量读，与上游轮询方式一致 |
| `POST .../diagnose`、`.../diagnosis/adopt` | 同路径 | 对齐 | 诊断走本地 LLM 配置 + 知识库复用 |
| `GET /api/deployments`、`DELETE` | 同路径 | 对齐 | |
| `GET /api/deployments/:id` | 同路径 | **本轮补齐** | 返回部署记录本身（含 `run_id`、`probe`） |
| `POST /api/deployments/:id/diagnose` | 同路径 | **本轮补齐** | 转给该 `run_id` 的运行诊断；运行已被裁掉 → 404 而不是 500 |
| `GET/PUT /api/config/llm`、`POST .../test` | 同路径 | 对齐 | key 只进不出（掩码） |
| `GET /api/config/ssh-defaults` | 同路径 | 对齐 | |
| `GET /api/kb`、`POST /api/kb`、`DELETE /api/kb/:id` | 同路径 | 对齐 | |
| `POST /api/webhook/:id` | 同路径 | 对齐（鉴权载体不同） | 本仓只认 `?secret=`；上游还看 `X-Webhook-Secret` 头（Lume 读不到请求头） |
| `/.well-known/agent-card.json`、`POST /a2a`、`/peer/*` | 同路径 | 对齐 | 见下节 A2A 差异 |
| 本仓独有：`.../deploy-versions`、`.../rollback`、`/api/runs/archive`、`/api/runs/:id/restore`、`/api/meta`、`/api/overview` | — | 超集 | 回滚/归档是上游没有的能力（本次取代过程中补的） |

## 有意差异（框架层限制或取舍）

1. **`/metrics` 被框架占用。** lume 的 agent-httpd 在自定义路由之前就拦截
   `/metrics`，返回它自己的 `agenthttpd_*` 计数（`http_route.c` 里硬编码），脚本
   层改不了。控制面指标因此挂在 **`/metrics/cicdkit`**（并给 `/api/metrics` 别名）。
   Prometheus 的 scrape path 需要相应指过来；指标名、HELP 文案、标签枚举与上游
   完全一致（`cicdkit_active_runs`、`cicdkit_max_concurrent`、
   `cicdkit_runs_total{status=}`、`cicdkit_deploys_total`、
   `cicdkit_probe_total{result=}`、`cicdkit_build_seconds`/`cicdkit_deploy_seconds`
   直方图，桶边界同为 10/30/60/120/300/600/1800/3600/+Inf）。
   Content-Type 只有 `text/plain`（没有 `version=0.0.4` 参数），Prometheus 照样能抓。

2. **直方图数据来自新运行。** Lume 没有日期解析内建，ISO 字符串减不出秒数；
   runner 因此给每一步加了 `started_ts`/`ended_ts`（unix 整秒），控制面相减得
   时长。**只有改版之后跑过的运行才进直方图**，历史运行补不了（旧记录没有这些
   字段），所以刚切换时 `cicdkit_build_seconds_count` 会明显小于运行总数——这是
   预期，不是丢数据。

3. **身份边界换成 `HTPASSWD_FILE` + 角色口令。** 上游用 `X-API-Token` /
   `Authorization: Bearer` 做常量时间比较；Lume 的请求对象读不到请求头，所以
   本仓用 Basic Auth 做真身份，并用 `CICD_ACCOUNTS_FILE` + `CICD_ACCOUNTS_ENFORCE` 把用户绑定到角色
   （参考 kb-abac 的身份/授权分离）。`?role=` 只能在该账号被授予的角色里选，不再自报提权；
   `CICD_ACCESS_RESOURCES_FILE` 再把每个入口写成 `资源 → 动作 + min_role`，路由不再写死角色。
   资源表读不到或条目缺失按 fail-closed 拒绝；只读数据接口（项目/运行/部署/知识库/
   LLM 配置/云环境/审计）也在身份模式下接入 `*-read` 资源，旧 `?role=` 模式仍保持
   Basic Auth 登录可读。`CICD_ROLE_MAP` 仅保留为旧部署兼容路径。

4. **`GET /a2a` 回 405，不是 302。** 上游 302 到 `/`；Lume 的路由信封发不出
   `Location` 头，伪造一个「没有 Location 的 302」只会让客户端困惑，所以显式 405。

5. **`POST /peer/relay` 固定 410 Gone。** 上游也是退役语义，这里保留同样的状态码
   让旧调用方知道「这条路没了」，而不是 404。

6. **发布后探针由控制面在落账时补做。** 上游把 probe 当成 pipeline 的独立阶段；
   本仓在部署成功的运行转为终态时，按项目 `probe.url` 探一次 HTTP（`ok`/`fail`/
   `err`/`skip`），结果写进部署记录，不阻塞发布结论。控制面跑在容器里，配成
   `127.0.0.1` 的目标探到的是容器自身，这类结果只作参考。

6. **A2A 任务有保留上限，但不删除原始日志。** 任务落在 SQLite 的 `a2a_tasks`，
   默认保留 1000 条（`CICD_A2A_TASK_KEEP`，最少 10）；只裁终态任务，
   `submitted` / `working` / `input-required` 不参与。上游一任务一文件、删了就删，
   这里不引入文件删除，避免 Lume 无 `remove_file` 的问题。

7. **peer 面不加密。** 与上游一致：HMAC 只保证完整性和身份，不保证机密性；
   要跨公网就跑在 WireGuard / 反代 TLS 后面。

8. **`tag_strategy=git-sha` 未实现。** 早期就放弃了这个策略（构建参数走
   `build_args` + 时间戳 tag），上游该字段在本仓按未知值处理。

## A2A / peer 面

六端点、五种只读能力、任务状态机、签名串（`node\nts\nnonce\nscope`）、
shared/derived 两种凭据模式、`unknown peer` 拒绝、过期 `ts` 拒绝、body 篡改失效，
均与上游同形，gate 里有 20+ 条断言覆盖。差异只有上表第 4、5、6、7 条。

## 前端

- 部署页每行可点：直接打开那次运行的抽屉（日志 + AI 诊断），与上游
  「部署 → 诊断」的落点一致；`POST /api/deployments/:id/diagnose` 同时提供给
  自动化/脚本直接调用。
- 访客统计目前只有 API，没有面板：本仓没有「项目详情页」，项目列表页塞一列
  访客数会很吵。需要时再加独立详情页，接口已经就绪（三种返回形态都实现并实测）。

## 监控接入（与上游并行期）

lume 的控制面容器已挂到 tsm-hub Prometheus 的共享网络 `cicd-monitor`，
tsm-hub 里新增了一个并行 job：

```yaml
- job_name: cicdkit-lume
  metrics_path: /metrics/cicdkit
  targets: ["cicdkit-lume:18107"]
```

上游 job `cicdkit`（`cicdkit:8080/metrics`）保持不动，两边同时抓。Grafana 新增
面板 `cicdkit-lume CI/CD 监控（并行期）`（uid `cicdkit-lume`），所有查询都按
`job="cicdkit-lume"` 过滤，所以两套同名指标不会混在一起。

**正式切换时**：把 job `cicdkit` 的 target 改成 `cicdkit-lume:18107`、路径改成
`/metrics/cicdkit`，删掉并行 job，并把面板的 job 过滤改回去（或直接沿用
`cicdkit-lume` 面板）；告警 `CicdkitDown` 随之自动盯上 lume。

## LLM 诊断

上游 `llm.json` 的配置已搬到 lume 的 settings（同一个网关
`http://host.docker.internal:19070/v1`、同一把 key、同一段 system 提示词），
model 选 `chat`（网关把它映射到 `fastpath:codegen`，实测 4s 内返回；
`auto`/`deepseek-v4-flash` 在该网关排队常超 60s，做诊断不划算）。

注意这是 **tsm-hub 网关**（宿主 19070 → 容器 9070），不是 `tsmhub-lume`。
`tsmhub-lume`（18108）虽然也透传 `/v1/*`，但要求客户端用 `X-Api-Key` 传
`sk-tr-…`（Lume 脚本层读不到 `Authorization`），而 cicdkit-lume 的客户端发的是
`Authorization: Bearer`，直指过去只会得到 `missing_key`。等 tsm-hub 真正被
tsmhub-lume 取代时，要么前者支持 Bearer、要么 cicdkit-lume 换用 `X-Api-Key`，
再改 base_url 即可。

迁移时修掉一个 `chat_url` 的偏移 bug：原来用 `len(base)-4` 比 `"/v1"`，
比的是「含前一字符的 4 位尾巴」，永远不相等，导致 base 已带 `/v1` 时又拼成
`/v1/v1/chat/completions`（网关 404）。现在按字面量长度比较。

## 执行面加固（2026-11）

- **日志区间读**：控制面优先走 runner `GET /jobs/:id/log?from=…&max=…`（单次 ≤256 KiB），
  不再每 1.5s 把整份日志 `read_file` 进 DSL；runner 重启丢 job 或老运行没有 `job_id`
  时回落到共享日志目录。
- **目录浏览 realpath**：`/api/fs/list` 先做字符串前缀校验（拒 `..`），再由 runner
  `EvalSymlinks` 后用真实路径比根；指向根外的软链接条目直接不返回。纯字符串校验
  挡不住 `root/link -> /etc`，这是原来的一处越权读。
- **诊断门禁**：两个 `diagnose` 端点要求任意已知角色（role-map 模式下仍需口令），
  并加全局每分钟 3 次的模型调用限额；同一 run 命中缓存时不计数。
- **runner 令牌必填**：compose 里 `RUNNER_AUTH` 不再是 `change-me-runner` 弱默认，
  `make docker` 会生成 `.data/runner.token`（0600）并注入；默认白名单去掉 `sudo`。
- **Prometheus 认证**：`HTPASSWD_FILE` 会同时保护 `/metrics/cicdkit`。现在 compose
  默认启用，用户名/口令写在 `.env`（`CICDKIT_BASIC_USER` / `CICDKIT_BASIC_PASS`），
  `make auth` 派生到 `~/.config/cicdkit-lume`；tsm-hub 的 job 已配 `basic_auth`
  （用户名/口令都用文件），容器健康检查也带同一份凭据。

## 第二批优化（2026-11）

- **归档保留上限**：新增 `CICD_ARCHIVE_KEEP`（默认 1000）。原来归档是「只进不出」的
  防误删缓冲，长期跑会在 `runs_archive` 和 `logs-archive/` 里无限增长；现在每次归档后
  按 `archived_ts ASC` 裁掉最老的，裁之前把归档日志截成 0 字节再删行。
- **删除项目级联**：`DELETE /api/projects/:id` 原来只删 `projects` 行，运行、归档、
  部署、知识库全部成为孤儿；现在统一走 `delete_project_cascade`，一并截断日志并删除，
  响应里带 `cascade: {runs, archive, deployments, kb}` 统计。
- **列表 limit 上限**：所有列表接口的 `limit` 统一经 `qlimit` 截到 500，避免
  `?limit=1000000` 把整库查出来再序列化。
- **指标补齐**：新增 `cicdkit_queued_runs`、`cicdkit_runner_up`（runner `/healthz` 探活
  1/0）、`cicdkit_archive_runs`；tsm-hub 侧对应新增 `CicdkitLumeRunnerDown` 与
  `CicdkitLumeQueueStuck` 两条告警。
- **日志脱敏扩指纹**：除 `sk-`、`Bearer`、`*_KEY/SECRET/TOKEN` 外，新增 GitHub
  （`ghp_/gho_/ghu_/ghs_/ghr_`）、GitLab（`glpat-`）、Slack（`xoxb-/xoxp-/xoxa-/xoxr-/xoxs-`）
  与 AWS（`AKIA/ASIA`）的 token 形态，只保留前缀。
- **备份**：`make backup` 用 `sqlite3 .backup` 在线备份到 `.data/backups/store-<ts>.db`
  （0600，目录 700），保留 `BACKUP_KEEP`（默认 14）份。
- **镜像对齐**：`Dockerfile` 的 UI 构建阶段默认 `node:24-alpine`，Lume 二进制阶段默认
  与 compose 一致的 `lume-bin:0.14.2`。
