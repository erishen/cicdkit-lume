import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentResult, AccessEvent, Deployment, Diagnosis, EnvironmentAction, EnvironmentGroup, FsEntry, Health, KBEntry, LLMConfig, Meta, Overview, Project, Release, ReleasePlan, ReleaseStage, Run, RunLog, ScanCandidate, StageResult, Visits } from '../api'
import { API, Badge, Spinner, ErrorBox, StatCard, ROLE_LABEL, METHOD_LABEL, PROBE_LABEL, targetEnv, envLabel, deployOptions, deployPortFor, targetNeedsPort, releaseStatusLabel, releaseStageShort, fmtTime, fmtNumber, statusClass } from '../shared'

// ---------- 授权判定审计 ----------

function exportAudit(rows: unknown[], prefix: string) {
  const blob = new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `cicdkit-${prefix}-${new Date().toISOString().slice(0, 10)}.json`
  a.click()
  URL.revokeObjectURL(url)
}

function localEpoch(value: string): number | undefined {
  if (!value) return undefined
  const ms = new Date(value).getTime()
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined
}

export function AuditPage() {
  const [kind, setKind] = useState<'access' | 'env'>('access')
  const [events, setEvents] = useState<AccessEvent[]>([])
  const [envActions, setEnvActions] = useState<EnvironmentAction[]>([])
  const [user, setUser] = useState('')
  const [resource, setResource] = useState('')
  const [host, setHost] = useState('')
  const [since, setSince] = useState('')
  const [until, setUntil] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const from = localEpoch(since)
      const to = localEpoch(until)
      if (from && to && from > to) throw new Error('开始时间不能晚于结束时间')
      if (kind === 'access') {
        const res = await API.auditAccess({
          user: user.trim() || undefined,
          resource: resource.trim() || undefined,
          since: from,
          until: to,
          limit: 100,
        })
        setEvents(res.events || [])
      } else {
        const res = await API.listEnvironmentActions(host.trim() || undefined, 100, from, to)
        setEnvActions(res.actions || [])
      }
      setError('')
    } catch (e: any) {
      setError(e.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [kind, user, resource, host, since, until])

  useEffect(() => {
    load()
  }, [load])

  const rows = kind === 'access' ? events : envActions
  const current = kind === 'access' ? events : envActions

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>审计</h1>
          <p className="muted">
            {kind === 'access'
              ? '每次资源/动作授权判定都留痕：谁、什么角色、放行还是拒绝'
              : '云环境受控动作的执行审计：主机、目标、动作和最终状态'}
          </p>
        </div>
        <div className="row">
          {kind === 'access' ? (
            <>
              <input
                className="input"
                placeholder="按用户过滤…"
                value={user}
                onChange={(e) => setUser(e.target.value)}
              />
              <input
                className="input"
                placeholder="按资源过滤…"
                value={resource}
                onChange={(e) => setResource(e.target.value)}
              />
            </>
          ) : (
            <input
              className="input"
              placeholder="按主机过滤…"
              value={host}
              onChange={(e) => setHost(e.target.value)}
            />
          )}
          <button className="btn" onClick={load} disabled={loading}>
            刷新
          </button>
          <button className="btn ghost" onClick={() => exportAudit(rows, kind)} disabled={current.length === 0}>
            导出
          </button>
        </div>
      </div>

      <div className="row wrap" style={{ marginBottom: 14, justifyContent: 'space-between' }}>
        <div className="row">
          <button className={kind === 'access' ? 'btn' : 'btn ghost'} onClick={() => setKind('access')}>
            授权判定
          </button>
          <button className={kind === 'env' ? 'btn' : 'btn ghost'} onClick={() => setKind('env')}>
            云环境动作
          </button>
        </div>
        <div className="row wrap">
          <span className="muted small">时间范围</span>
          <input
            className="input"
            type="datetime-local"
            value={since}
            onChange={(e) => setSince(e.target.value)}
            aria-label="开始时间"
          />
          <span className="muted small">至</span>
          <input
            className="input"
            type="datetime-local"
            value={until}
            onChange={(e) => setUntil(e.target.value)}
            aria-label="结束时间"
          />
          {(since || until) && (
            <button
              className="btn ghost"
              onClick={() => {
                setSince('')
                setUntil('')
              }}
            >
              清除时间
            </button>
          )}
        </div>
      </div>

      {error && <ErrorBox error={error} onRetry={load} />}

      {loading && current.length === 0 ? (
        <Spinner label={kind === 'access' ? '正在读取审计记录…' : '正在读取云环境动作…'} />
      ) : current.length === 0 ? (
        <div className="empty">
          {kind === 'access'
            ? '还没有授权记录。触发一次写操作或拒绝后，这里会出现。'
            : '还没有云环境动作。到「云环境」页执行一次 helm-history 或重启后，这里会出现。'}
        </div>
      ) : (
        <>
          <p className="muted small">最近 {current.length} 条，按时间倒序</p>
          {kind === 'access' ? (
            <table className="table">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>用户</th>
                  <th>角色</th>
                  <th>资源</th>
                  <th>动作</th>
                  <th>判定</th>
                  <th>说明</th>
                </tr>
              </thead>
              <tbody>
                {events.map((e, i) => (
                  <tr key={e.id || `audit-${i}`}>
                    <td className="muted small">{fmtTime(e.created_at)}</td>
                    <td>{e.user || '—'}</td>
                    <td className="muted">{ROLE_LABEL[e.role || ''] || e.role || '—'}</td>
                    <td className="mono small">{e.resource || '—'}</td>
                    <td className="mono small">{e.action || '—'}</td>
                    <td>
                      <span className={e.allowed ? 'badge ok' : 'badge err'}>
                        {e.allowed ? '放行' : '拒绝'}
                      </span>
                    </td>
                    <td className="muted small" title={e.reason || ''}>
                      {e.allowed ? e.label || '—' : e.reason || e.label || '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>主机</th>
                  <th>项目 / 目标</th>
                  <th>动作</th>
                  <th>状态</th>
                  <th>操作者</th>
                  <th>job</th>
                </tr>
              </thead>
              <tbody>
                {envActions.map((e, i) => (
                  <tr key={e.id || `env-audit-${i}`}>
                    <td className="muted small">{fmtTime(e.created_at)}</td>
                    <td className="mono small">{e.host || '—'}</td>
                    <td className="muted small">
                      {e.project_name || e.project_id || '—'} / {e.target || '—'}
                    </td>
                    <td className="mono small">{e.action_label || e.action || '—'}</td>
                    <td>
                      <Badge status={e.status} />
                    </td>
                    <td>{e.actor || '—'}</td>
                    <td className="mono small" title={e.error || ''}>
                      {e.job_id || '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </div>
  )
}
