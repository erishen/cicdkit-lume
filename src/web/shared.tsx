// src/web/app.tsx — CICDKit 控制台（React 18 + 原生 fetch）
//
// 页面：总览 / 项目 / 访客 / 运行 / 部署 / 云环境 / Agent(Text2SQL) / 知识库 / 审计。所有数据来自同源 Lume BFF（/api/*），
// 浏览器不持有 cicdkit 的 API Token。

import type { Project, ReleaseStage } from './api'
export * from './api'


export const ROUTES = ['overview', 'projects', 'visits', 'runs', 'deployments', 'environments', 'agent', 'kb', 'audit'] as const
export type Route = (typeof ROUTES)[number]

export const NAV: Array<{ key: Route; label: string }> = [
  { key: 'overview', label: '总览' },
  { key: 'projects', label: '项目' },
  { key: 'visits', label: '访客' },
  { key: 'runs', label: '运行' },
  { key: 'deployments', label: '部署' },
  { key: 'environments', label: '云环境' },
  { key: 'agent', label: 'Agent' },
  { key: 'kb', label: '知识库' },
  { key: 'audit', label: '审计' },
]

export const ROLE_LABEL: Record<string, string> = {
  agent_operator: '操作员',
  agent_reviewer: '一审',
  agent_reviewer_second: '二审',
  human_admin: '终审',
}

export const STATUS_LABEL: Record<string, string> = {
  queued: '排队中',
  running: '运行中',
  success: '成功',
  failed: '失败',
  canceled: '已取消',
  submitted: '已提交',
  submit_failed: '提交失败',
}

export const METHOD_LABEL: Record<string, string> = {
  'local-k3s': '本地 k3s',
  ssh: 'SSH 主机',
  'kubectl-apply': 'kubectl apply',
  'kubectl-set-image': 'kubectl set-image',
  helm: 'Helm',
}

export const PROBE_LABEL: Record<string, string> = {
  ok: '通过',
  skip: '跳过',
  fail: '未达标',
  err: '出错',
}

export type DeployEnv = 'test' | 'prod' | ''

export type DeployOption = {
  name: string
  spec: Project['deploy']
  env: DeployEnv
  envLabel: string
}

// 与后端 validate.target_env 保持同一套规则：显式 environment 优先，
// 现有目标按名称推断（腾讯云=测试、阿里云=生产）。target 名不在这里重复拼字符串。
export function targetEnv(name: string, spec?: Project['deploy']): DeployEnv {
  const explicit = ((((spec as Record<string, unknown>)?.environment || (spec as Record<string, unknown>)?.env || '') as string)).trim().toLowerCase()
  if (['test', 'testing', 'staging'].includes(explicit)) return 'test'
  if (['prod', 'production', 'prd'].includes(explicit)) return 'prod'
  const low = name.toLowerCase()
  if (low.includes('腾讯') || low.includes('测试') || low.includes('staging')) return 'test'
  if (low.includes('阿里') || low.includes('生产') || low.includes('线上') || low.includes('正式') ||
      low.includes('prod') || low.includes('prd')) return 'prod'
  return ''
}

export function envLabel(env: DeployEnv): string {
  return env === 'test' ? '测试' : env === 'prod' ? '生产' : '未定义'
}

export const RELEASE_STATUS_LABEL: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  ready: '待下一阶段',
  success: '成功',
  failed: '失败',
  canceled: '已取消',
  pending: '待执行',
  missing: '未配置',
}

export const RELEASE_STAGE_SHORT: Record<string, string> = {
  build: '构建',
  local: '本地',
  test: '腾讯',
  prod: '生产',
  default: '目标',
}

export function releaseStatusLabel(status?: string): string {
  if (!status) return '未开始'
  return RELEASE_STATUS_LABEL[status] || status
}

export function releaseStageShort(stage: ReleaseStage): string {
  return RELEASE_STAGE_SHORT[stage.env] || stage.label || stage.env
}

export function deployOptions(p: Project): DeployOption[] {
  if (p.targets && p.targets.length > 0) {
    return p.targets.map((t) => {
      const spec = t as Project['deploy']
      return { name: t.name, spec, env: targetEnv(t.name, spec), envLabel: envLabel(targetEnv(t.name, spec)) }
    })
  }
  const spec = p.deploy
  const env = targetEnv('', spec)
  return [{ name: '', spec, env, envLabel: envLabel(env) }]
}

// 生产目标配置里的端口只作历史参考，发布时必须重新填；测试目标缺省 8080。
export function deployPortFor(opt: DeployOption): string {
  if (!targetNeedsPort(opt)) return ''
  if (opt.env === 'prod') return ''
  if (opt.env === 'test') return '8080'
  return opt.spec?.ssh_probe_port || ''
}

export function targetNeedsPort(opt: DeployOption): boolean {
  const m = (opt.spec?.method || '').trim()
  return m === '' || m === 'ssh'
}


export const ROLE_KEY = 'cicdkit_lume_role'
// 服务端下发默认角色时只应用一次，之后用户在顶栏切换的选择继续生效。
export const ROLE_DEFAULT_MARK = 'cicdkit_lume_role_default_applied'

export function readRole(): string {
  try {
    const r = localStorage.getItem(ROLE_KEY) || ''
    return ['agent_operator', 'agent_reviewer', 'agent_reviewer_second', 'human_admin'].includes(r)
      ? r
      : 'agent_operator'
  } catch {
    return 'agent_operator'
  }
}

export function writeRole(role: string) {
  try {
    localStorage.setItem(ROLE_KEY, role)
  } catch {
    /* 隐私模式忽略 */
  }
}

export function routeFromPath(): Route {
  const p = location.pathname.replace(/^\/+|\/+$/g, '')
  return (ROUTES as readonly string[]).includes(p) ? (p as Route) : 'overview'
}

export function fmtTime(s?: string): string {
  if (!s) return '—'
  const t = new Date(s)
  if (isNaN(t.getTime()) || t.getFullYear() < 2000) return '—'
  const p = (n: number) => String(n).padStart(2, '0')
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`
}

export function fmtNumber(n?: number): string {
  return typeof n === 'number' ? n.toLocaleString('zh-CN') : '—'
}

export function statusClass(status?: string): string {
  if (status === 'success' || status === 'ok') return 'badge ok'
  if (status === 'running') return 'badge run'
  if (status === 'queued') return 'badge queue'
  if (status === 'failed' || status === 'canceled' || status === 'err' || status === 'submit_failed') return 'badge err'
  return 'badge gray'
}

export function Badge({ status }: { status?: string }) {
  const label = STATUS_LABEL[status || ''] || PROBE_LABEL[status || ''] || status || '—'
  return <span className={statusClass(status)}>{label}</span>
}

export function Spinner({ label }: { label: string }) {
  return <div className="empty"><span className="spin" /> {label}</div>
}

export function ErrorBox({ error, onRetry }: { error: string; onRetry?: () => void }) {
  return (
    <div className="errorbox">
      <div>
        <strong>请求失败</strong>
        <p>{error}</p>
      </div>
      {onRetry && (
        <button className="btn" onClick={onRetry}>
          重试
        </button>
      )}
    </div>
  )
}

// ---------- 总览 ----------

export function StatCard({ label, value, tone }: { label: string; value: string | number; tone?: string }) {
  return (
    <div className={`stat ${tone || ''}`}>
      <div className="stat-value">{value}</div>
      <div className="stat-label">{label}</div>
    </div>
  )
}
