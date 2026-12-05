import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentResult, AccessEvent, Deployment, Diagnosis, EnvironmentAction, EnvironmentGroup, FsEntry, Health, KBEntry, LLMConfig, Meta, Overview, Project, Release, ReleasePlan, ReleaseStage, Run, RunLog, ScanCandidate, StageResult, Visits } from '../api'
import { API, Badge, Spinner, ErrorBox, StatCard, ROLE_LABEL, METHOD_LABEL, PROBE_LABEL, targetEnv, envLabel, deployOptions, deployPortFor, targetNeedsPort, releaseStatusLabel, releaseStageShort, fmtTime, fmtNumber, statusClass } from '../shared'

// 聚合接口降级时优先显示第一个非空的原因（项目/运行/部署三条上游调用各自独立失败）。
function overviewError(o: Overview): string {
  const e = o.errors || {}
  return e.projects || e.runs || e.deployments || '上游不可达'
}

export function OverviewPage({ role }: { role: string }) {
  const [data, setData] = useState<Overview | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      setData(await API.overview(role))
    } catch (e: any) {
      setError(e.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [role])

  useEffect(() => {
    load()
    const t = window.setInterval(() => { if (!document.hidden) load() }, 15000)
    return () => window.clearInterval(t)
  }, [load])

  if (loading && !data) return <Spinner label="正在聚合上游数据…" />
  if (error) return <ErrorBox error={error} onRetry={load} />
  if (!data) return null

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>总览</h1>
          <p className="muted">
            上游 <code>{data.upstream}</code>{' '}
            {data.connected ? <span className="dot ok" /> : <span className="dot err" />}
            {data.connected ? '在线' : '不可用'}
          </p>
          {/* 聚合接口按 5s 降级：连不上时拿到的是「部分数据 + connected:false」，把上游给的原因显示出来 */}
          {data.connected ? null : (
            <p className="muted">上游错误：{overviewError(data)}</p>
          )}
        </div>
        <button className="btn" onClick={load}>
          刷新
        </button>
      </div>

      <div className="stats">
        <StatCard label="项目" value={fmtNumber(data.projects)} />
        <StatCard label="运行记录" value={fmtNumber(data.runs)} />
        <StatCard label="运行中" value={fmtNumber(data.running)} tone={data.running ? 'warn' : ''} />
        <StatCard label="失败 / 取消" value={fmtNumber(data.failed)} tone={data.failed ? 'bad' : ''} />
        <StatCard label="部署记录" value={fmtNumber(data.deployments)} />
      </div>

      <div className="grid2">
        <section className="panel">
          <div className="panel-head">
            <h2>最近运行</h2>
          </div>
          {data.recent_runs.length === 0 ? (
            <div className="empty">还没有运行记录</div>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>项目</th>
                  <th>状态</th>
                  <th>触发</th>
                  <th>时间</th>
                </tr>
              </thead>
              <tbody>
                {data.recent_runs.map((r) => (
                  <tr key={r.id}>
                    <td>{r.project_name || r.project_id}</td>
                    <td><Badge status={r.status} /></td>
                    <td className="muted">{r.trigger === 'webhook' ? 'Webhook' : '手动'}</td>
                    <td className="muted">{fmtTime(r.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>

        <section className="panel">
          <div className="panel-head">
            <h2>最近部署</h2>
          </div>
          {data.recent_deployments.length === 0 ? (
            <div className="empty">还没有部署记录</div>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>项目</th>
                  <th>方式</th>
                  <th>状态</th>
                  <th>时间</th>
                </tr>
              </thead>
              <tbody>
                {data.recent_deployments.map((d) => (
                  <tr key={d.id}>
                    <td>{d.project_name || d.project_id}</td>
                    <td className="muted">{d.target || METHOD_LABEL[d.method || ''] || d.method || '—'}</td>
                    <td><Badge status={d.status} /></td>
                    <td className="muted">{fmtTime(d.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      </div>

      <p className="muted small">当前操作角色：{ROLE_LABEL[role] || role}（仅发布闸门使用）</p>
    </div>
  )
}

