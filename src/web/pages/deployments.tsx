import { RunDrawer } from './runs'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentResult, AccessEvent, Deployment, Diagnosis, EnvironmentAction, EnvironmentGroup, FsEntry, Health, KBEntry, LLMConfig, Meta, Overview, Project, Release, ReleasePlan, ReleaseStage, Run, RunLog, ScanCandidate, StageResult, Visits } from '../api'
import { API, Badge, Spinner, ErrorBox, StatCard, ROLE_LABEL, METHOD_LABEL, PROBE_LABEL, targetEnv, envLabel, deployOptions, deployPortFor, targetNeedsPort, releaseStatusLabel, releaseStageShort, fmtTime, fmtNumber, statusClass } from '../shared'

// ---------- 部署 ----------

export function DeploymentsPage({ role }: { role: string }) {
  const [items, setItems] = useState<Deployment[]>([])
  const [projects, setProjects] = useState<Project[]>([])
  const [projectId, setProjectId] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  // 部署记录本身不带日志，点行打开那次运行（RunDrawer 里能看日志、跑 AI 诊断）。
  const [openRun, setOpenRun] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const page = await API.listDeployments({ project_id: projectId || undefined, limit: 100 })
      setItems(page.deployments || [])
      setError('')
    } catch (e: any) {
      setError(e.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [projectId])

  useEffect(() => {
    API.listProjects()
      .then((p) => setProjects(p.projects || []))
      .catch(() => setProjects([]))
  }, [])

  useEffect(() => {
    load()
  }, [load])

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>部署</h1>
          <p className="muted">发布历史，按时间倒序</p>
        </div>
        <div className="row">
          <select className="input" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
            <option value="">全部项目</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <button className="btn" onClick={load}>
            刷新
          </button>
        </div>
      </div>

      {error && <ErrorBox error={error} onRetry={load} />}
      {loading && items.length === 0 ? (
        <Spinner label="正在读取部署记录…" />
      ) : items.length === 0 ? (
        <div className="empty">没有部署记录</div>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>项目</th>
              <th>方式</th>
              <th>目标</th>
              <th>镜像</th>
              <th>状态</th>
              <th>时间</th>
              <th>运行</th>
            </tr>
          </thead>
          <tbody>
            {items.map((d) => (
              <tr
                key={d.id}
                onClick={() => d.run_id && setOpenRun(d.run_id)}
                style={d.run_id ? { cursor: 'pointer' } : undefined}
              >
                <td>{d.project_name || d.project_id}</td>
                <td className="muted">{METHOD_LABEL[d.method || ''] || d.method || '—'}</td>
                <td className="muted">{d.target || d.namespace || d.cluster || '—'}</td>
                <td className="mono muted small">{d.image_ref || '—'}</td>
                <td><Badge status={d.status} /></td>
                <td className="muted">{fmtTime(d.created_at)}</td>
                <td>
                  {d.run_id ? (
                    <button
                      className="btn ghost"
                      onClick={(e) => {
                        e.stopPropagation()
                        setOpenRun(d.run_id || '')
                      }}
                      title="打开这次运行：看日志 / AI 诊断"
                    >
                      查看 / 诊断
                    </button>
                  ) : (
                    <span className="muted">—</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {openRun && (
        <RunDrawer runId={openRun} role={role} onClose={() => setOpenRun('')} onChanged={load} />
      )}
    </div>
  )
}
