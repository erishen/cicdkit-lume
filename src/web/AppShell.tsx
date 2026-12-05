import { useCallback, useEffect, useState } from 'react'
import { API, Health, Meta, readRolePass, writeRolePass } from './api'
import { NAV, ROLE_LABEL, ROLE_DEFAULT_MARK, Route, readRole, writeRole, routeFromPath } from './shared'
import { OverviewPage } from './pages/overview'
import { VisitsPage } from './pages/visits'
import { ProjectsPage } from './pages/projects'
import { RunsPage, LLMSettings } from './pages/runs'
import { DeploymentsPage } from './pages/deployments'
import { EnvironmentsPage } from './pages/environments'
import { AgentPage } from './pages/agent'
import { KBPage } from './pages/kb'
import { AuditPage } from './pages/audit'

// ---------- App ----------

export default function App() {
  const [route, setRoute] = useState<Route>(routeFromPath())
  const [health, setHealth] = useState<Health | null>(null)
  const [meta, setMeta] = useState<Meta | null>(null)
  const [role, setRole] = useState<string>(readRole())
  const [rolePass, setRolePass] = useState<string>(readRolePass())
  const [showLLM, setShowLLM] = useState(false)

  const navigate = (next: Route) => {
    if (next === route) return
    history.pushState({}, '', next === 'overview' ? '/' : '/' + next)
    setRoute(next)
  }

  useEffect(() => {
    const onPop = () => setRoute(routeFromPath())
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  useEffect(() => {
    const poll = () => {
      API.health()
        .then(setHealth)
        .catch(() => setHealth(null))
    }
    poll()
    const t = window.setInterval(() => { if (!document.hidden) poll() }, 20000)
    return () => window.clearInterval(t)
  }, [])

  const loadMeta = useCallback(() => {
    API.meta()
      .then(setMeta)
      .catch(() => setMeta(null))
  }, [])

  useEffect(() => {
    loadMeta()
  }, [loadMeta])

  const changeRole = (next: string) => {
    setRole(next)
    writeRole(next)
  }

  const changePass = (next: string) => {
    setRolePass(next)
    writeRolePass(next)
  }

  // 默认角色（CICD_DEFAULT_ROLE）只在第一次见到时套用：单人用 cicd 账号登录时
  // 不必每次手动把顶栏从「操作员」切到「终审」；之后用户自己切换仍会被记住。
  useEffect(() => {
    const def = meta?.approval.default_role
    if (!def || !Object.keys(ROLE_LABEL).includes(def)) return
    try {
      if (localStorage.getItem(ROLE_DEFAULT_MARK) === def) return
      changeRole(def)
      localStorage.setItem(ROLE_DEFAULT_MARK, def)
    } catch {
      /* 隐私模式：不记忆，但本次仍切过去 */
      changeRole(def)
    }
  }, [meta])

  const approvalMode = meta?.approval.mode || 'off'
  const identityBound = meta?.approval.auth === 'identity'
  const roleOptions = identityBound ? meta?.approval.roles || [] : Object.keys(ROLE_LABEL)

  // 身份绑定后，顶栏只能选该账号被授予的角色；localStorage 里的旧角色
  // 如果不在授予列表里，自动落到第一个可用角色。
  useEffect(() => {
    if (!identityBound) return
    // 身份模式不需要角色口令；清掉旧模式可能留下的明文，避免继续跟着 URL 走。
    setRolePass('')
    writeRolePass('')
    if (roleOptions.length === 0) return
    if (!roleOptions.includes(role)) changeRole(roleOptions[0])
  }, [identityBound, roleOptions.join(','), role])

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand" onClick={() => navigate('overview')}>
          <span className="logo">◆</span>
          <div>
            <strong>CICDKit</strong>
          </div>
        </div>

        <nav className="nav">
          {NAV.map((n) => (
            <button
              key={n.key}
              className={route === n.key ? 'nav-item active' : 'nav-item'}
              onClick={() => navigate(n.key)}
            >
              {n.label}
            </button>
          ))}
        </nav>

        <div className="row">
          <label className="role">
            <span className="muted small">角色</span>
            <select
              className="input small"
              value={role}
              onChange={(e) => changeRole(e.target.value)}
              title={identityBound ? `Basic Auth 用户 ${meta?.approval.user || ''} 被授予的角色` : ''}
            >
              {roleOptions.map((r) => (
                <option key={r} value={r}>
                  {ROLE_LABEL[r] || r}
                </option>
              ))}
            </select>
          </label>

          {!identityBound && (
            <label className="role" title="控制面配了 CICD_ROLE_MAP 时，角色由口令反查（?pass=）；没配就留空">
              <span className="muted small">口令</span>
              <input
                className="input small"
                style={{ width: 104 }}
                placeholder="可选"
                value={rolePass}
                onChange={(e) => changePass(e.target.value)}
              />
            </label>
          )}

          <span className={approvalMode === 'off' ? 'chip' : 'chip warn'} title="发布审批闸门（CICD_DEPLOY_APPROVAL）">
            闸门 {approvalMode}
          </span>
          {meta?.approval.auth === 'role-map' && (
            <span className="chip" title="CICD_ROLE_MAP 已启用：角色只能由口令反查">
              口令绑定
            </span>
          )}
          {identityBound && (
            <span
              className={meta?.approval.identity_ok ? 'chip' : 'chip warn'}
              title={meta?.approval.identity_reason || '角色来自 Basic Auth 用户的账号表'}
            >
              {meta?.approval.identity_ok ? `身份 ${meta?.approval.user}` : '身份未绑定'}
            </span>
          )}

          <button
            className={meta?.llm?.enabled ? 'chip' : 'chip warn'}
            onClick={() => setShowLLM(true)}
            title={
              meta?.llm?.enabled
                ? `AI 诊断已启用：${meta.llm.base_url || ''} · ${meta.llm.model || ''}`
                : 'AI 诊断未配置，点击设置 LLM'
            }
          >
            LLM {meta?.llm?.enabled ? '开' : '未配置'}
          </button>

          <span className="health" title={health?.upstream || meta?.upstream || ''}>
            <span className={health?.ok ? 'dot ok' : 'dot err'} />
            {health ? (health.ok ? '执行器在线' : '执行器离线') : '检测中…'}
          </span>
        </div>
      </header>

      <main>
        {route === 'overview' && <OverviewPage role={role} />}
        {route === 'projects' && (
          <ProjectsPage role={role} roleOptions={roleOptions} onRoleChange={changeRole} />
        )}
        {route === 'visits' && <VisitsPage role={role} />}
        {route === 'runs' && <RunsPage role={role} />}
        {route === 'deployments' && <DeploymentsPage role={role} />}
        {route === 'environments' && <EnvironmentsPage role={role} />}
        {route === 'agent' && (
          <AgentPage role={role} llmEnabled={meta?.llm?.enabled} onOpenLLM={() => setShowLLM(true)} />
        )}
        {route === 'kb' && <KBPage role={role} />}
        {route === 'audit' && <AuditPage />}
      </main>

      {showLLM && (
        <LLMSettings role={role} onClose={() => setShowLLM(false)} onSaved={loadMeta} />
      )}
    </div>
  )
}
