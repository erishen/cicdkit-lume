import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentResult, AccessEvent, Deployment, Diagnosis, EnvironmentAction, EnvironmentGroup, FsEntry, Health, KBEntry, LLMConfig, Meta, Overview, Project, Release, ReleasePlan, ReleaseStage, Run, RunLog, ScanCandidate, StageResult, Visits } from '../api'
import { API, Badge, Spinner, ErrorBox, StatCard, ROLE_LABEL, METHOD_LABEL, PROBE_LABEL, targetEnv, envLabel, deployOptions, deployPortFor, targetNeedsPort, releaseStatusLabel, releaseStageShort, fmtTime, fmtNumber, statusClass } from '../shared'

// ---------- 云环境（只读 + 受控动作） ----------

type SnapshotState = {
  loading: boolean
  status?: string
  exit?: number
  done?: boolean
  log?: string
  error?: string
  title?: string
}

const ENV_ACTION_LABEL: Record<string, string> = {
  'helm-history': 'Helm 历史',
  'rollout-restart': '滚动重启',
  'docker-logs': '容器日志',
  'docker-restart': '重启容器',
}

const ENV_ACTION_DESC: Record<string, string> = {
  'helm-history': '读取该 Helm release 最近 10 次 revision。只读，不改动集群。',
  'rollout-restart': '对该 Helm 工作负载执行 rollout restart，Pod 会重新拉起。',
  'docker-logs': '读取该 Docker 容器最近 200 行日志。只读，不改动容器。',
  'docker-restart': '重启该 Docker 容器，服务会短暂中断。',
}

function EnvActionModal({
  group,
  project,
  action,
  role,
  onClose,
  onDone,
}: {
  group: EnvironmentGroup
  project: EnvironmentGroup['projects'][number]
  action: string
  role: string
  onClose: () => void
  onDone: () => void
}) {
  const label = ENV_ACTION_LABEL[action] || action
  const desc = ENV_ACTION_DESC[action] || ''
  const mutation = action === 'rollout-restart' || action === 'docker-restart'
  const canMutate = role === 'human_admin'
  const blocked = mutation && !canMutate

  const modalRef = useRef<HTMLDivElement>(null)
  const prevFocusRef = useRef<HTMLElement | null>(null)
  const [running, setRunning] = useState(false)
  const [jobId, setJobId] = useState('')
  const [status, setStatus] = useState('')
  const [exit, setExit] = useState(-1)
  const [done, setDone] = useState(false)
  const [log, setLog] = useState('')
  const [error, setError] = useState('')

  const close = () => {
    if (running) return
    onClose()
  }

  const run = async () => {
    setRunning(true)
    setError('')
    setLog('')
    setStatus('')
    setDone(false)
    try {
      const started = await API.environmentAction(
        group.host,
        { project_id: project.id, target: project.target || '', action },
        role || undefined,
      )
      setJobId(started.job_id)
      const deadline = Date.now() + 90000
      for (;;) {
        const st = await API.environmentSnapshotGet(started.job_id)
        setStatus(st.status)
        setExit(st.exit)
        setDone(st.done)
        setLog(st.log || '')
        if (st.error) setError(st.error)
        if (st.done) {
          setRunning(false)
          onDone()
          return
        }
        if (Date.now() > deadline) {
          setRunning(false)
          setError('动作读取超时；任务可能仍在远端执行，可用审计里的 job_id 排查')
          onDone()
          return
        }
        await new Promise((r) => setTimeout(r, 1500))
      }
    } catch (e: any) {
      setRunning(false)
      setError(e.message || String(e))
      onDone()
    }
  }

  // 打开弹窗即执行；重启类动作仍受角色门禁。执行结果持续留在弹窗里。
  useEffect(() => {
    prevFocusRef.current = document.activeElement as HTMLElement | null
    modalRef.current?.focus()
    return () => {
      prevFocusRef.current?.focus?.()
    }
  }, [])

  useEffect(() => {
    if (blocked) return
    void run()
    // 只在首次挂载时触发，后续不再自动重跑
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 弹窗打开时锁住母页面滚动，避免滚轮穿透。
  useEffect(() => {
    const body = document.body
    const prev = body.style.overflow
    body.style.overflow = 'hidden'
    return () => {
      body.style.overflow = prev
    }
  }, [])

  return (
    <div className="modal-mask" onClick={close}>
      <div
        className="modal"
        ref={modalRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={`${label} ${project.name || project.id}`}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation()
            close()
          }
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <h3>{label}「{project.name || project.id}」</h3>
          <button className="btn ghost" onClick={close} disabled={running}>
            ✕
          </button>
        </div>
        <div className="modal-body">
          <p className="muted small" style={{ margin: 0 }}>{desc}</p>

          <div className="deploy-target">
            <span className={project.environment === 'prod' ? 'env-pill prod' : project.environment === 'test' ? 'env-pill test' : 'env-pill'}>
              {project.environment === 'test' ? '测试' : project.environment === 'prod' ? '生产' : '未定义'}
            </span>
            <span className="muted small">
              {group.host} · {project.target || '默认目标'} · {METHOD_LABEL[project.method || ''] || project.method || '—'}
            </span>
          </div>

          {(project.namespace || project.release || project.container) && (
            <dl className="meta">
              {project.namespace && <div><dt>命名空间</dt><dd className="mono">{project.namespace}</dd></div>}
              {project.release && <div><dt>Release</dt><dd className="mono">{project.release}</dd></div>}
              {project.container && <div><dt>容器</dt><dd className="mono">{project.container}</dd></div>}
              {project.port && <div><dt>端口</dt><dd className="mono">{project.port}</dd></div>}
            </dl>
          )}

          {mutation && (
            <div className="notice err">
              这是会改变运行状态的动作，可能造成短暂中断；只允许终审角色执行。
              当前角色：{ROLE_LABEL[role] || role || '未知'}。
            </div>
          )}
          {blocked && <div className="notice err">当前角色不是终审，不能执行重启。请先在顶栏切换角色。</div>}
          {error && <div className="notice err">{error}</div>}

          {(jobId || log || running) && (
            <div className="env-action-result">
              <div className="env-snapshot-head">
                <strong>执行输出</strong>
                {running ? (
                  <Badge status="running" />
                ) : done ? (
                  <Badge status={exit === 0 ? 'success' : 'failed'} />
                ) : status ? (
                  <Badge status={status} />
                ) : null}
                {jobId && <span className="muted small mono">{jobId}</span>}
              </div>
              <pre className="env-log">{log || (running ? '等待远端输出…' : '')}</pre>
            </div>
          )}
        </div>
        <div className="modal-foot">
          {jobId ? (
            <button className="btn primary" onClick={close} disabled={running}>
              {running ? '执行中…' : '关闭'}
            </button>
          ) : (
            <>
              <button className="btn ghost" onClick={close} disabled={running}>
                取消
              </button>
              <button className={mutation ? 'btn danger' : 'btn primary'} onClick={run} disabled={running || blocked}>
                {running ? '执行中…' : mutation ? '确认重启' : '执行'}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

export function EnvironmentsPage({ role }: { role: string }) {
  const [groups, setGroups] = useState<EnvironmentGroup[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [snapshots, setSnapshots] = useState<Record<string, SnapshotState>>({})
  const [dialog, setDialog] = useState<{
    group: EnvironmentGroup
    project: EnvironmentGroup['projects'][number]
    action: string
  } | null>(null)
  const [audits, setAudits] = useState<Record<string, EnvironmentAction[]>>({})

  const refreshAudit = useCallback(async (host: string) => {
    try {
      const r = await API.listEnvironmentActions(host, 5)
      setAudits((prev) => ({ ...prev, [host]: r.actions || [] }))
    } catch {
      /* 审计读取失败不影响主视图 */
    }
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await API.listEnvironments()
      const next = res.environments || []
      setGroups(next)
      next.forEach((g) => void refreshAudit(g.host))
      setError('')
    } catch (e: any) {
      setError(e.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [refreshAudit])

  useEffect(() => {
    load()
  }, [load])

  // 固定只读快照：先提交 runner job，再轮询日志；不接收任何用户输入命令。
  const runSnapshot = async (host: string) => {
    setSnapshots((prev) => ({ ...prev, [host]: { loading: true } }))
    try {
      const started = await API.environmentSnapshot(host, role || undefined)
      const deadline = Date.now() + 90000
      for (;;) {
        const st = await API.environmentSnapshotGet(started.job_id)
        setSnapshots((prev) => ({
          ...prev,
          [host]: {
            loading: !st.done,
            status: st.status,
            exit: st.exit,
            done: st.done,
            log: st.log,
            error: st.error,
          },
        }))
        if (st.done) return
        if (Date.now() > deadline) {
          setSnapshots((prev) => ({ ...prev, [host]: { ...(prev[host] || {}), loading: false, error: '快照读取超时' } }))
          return
        }
        await new Promise((r) => setTimeout(r, 1500))
      }
    } catch (e: any) {
      setSnapshots((prev) => ({
        ...prev,
        [host]: { loading: false, error: e.message || String(e) },
      }))
    }
  }

  const canMutate = role === 'human_admin'

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>云环境</h1>
          <p className="muted">按 SSH 主机聚合项目与最近部署；快照只读，日志/历史只读，重启类动作需终审</p>
        </div>
        <div className="row">
          <button className="btn" onClick={load} disabled={loading}>
            {loading ? '读取中…' : '刷新'}
          </button>
        </div>
      </div>

      {error && <ErrorBox error={error} onRetry={load} />}
      {loading && groups.length === 0 ? (
        <Spinner label="正在聚合云环境…" />
      ) : groups.length === 0 ? (
        <div className="empty">还没有配置了 ssh_host 的发布目标</div>
      ) : (
        <div className="env-list">
          {groups.map((g) => {
            const snap = snapshots[g.host]
            const audit = audits[g.host] || []
            return (
              <section className="env-card" key={g.host}>
                <div className="env-head">
                  <div className="env-title">
                    <h2>{g.host}</h2>
                    <div className="env-sub">
                      <span className="mono">{g.user ? `${g.user}@` : ''}{g.host}{g.port ? `:${g.port}` : ''}</span>
                      {g.latest_at && <span className="muted small">最近发布 {fmtTime(g.latest_at)}</span>}
                    </div>
                  </div>
                  <div className="env-actions">
                    <span className="env-pill test">测试 {g.environments.test || 0}</span>
                    <span className="env-pill prod">生产 {g.environments.prod || 0}</span>
                    {(g.environments.other || 0) > 0 && <span className="env-pill">未定义 {g.environments.other}</span>}
                    <button className="btn ghost" onClick={() => runSnapshot(g.host)} disabled={snap?.loading}>
                      {snap?.loading ? '读取中…' : '只读快照'}
                    </button>
                  </div>
                </div>

                <div className="env-projects">
                  <table className="table compact">
                    <thead>
                      <tr>
                        <th>项目</th>
                        <th>目标</th>
                        <th>环境</th>
                        <th>方式</th>
                        <th>端口</th>
                        <th>最近发布</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {g.projects.map((p, idx) => (
                        <tr key={`${p.id}-${p.target || idx}`}>
                          <td>
                            <strong>{p.name || p.id}</strong>
                            {(p.namespace || p.release) && (
                              <div className="muted small mono">
                                {p.namespace || '—'}{p.release ? ` / ${p.release}` : ''}
                              </div>
                            )}
                          </td>
                          <td className="muted">{p.target || '—'}</td>
                          <td>
                            <span className={`env-pill ${p.environment || ''}`}>
                              {p.environment === 'test' ? '测试' : p.environment === 'prod' ? '生产' : '未定义'}
                            </span>
                          </td>
                          <td className="muted">{METHOD_LABEL[p.method || ''] || p.method || '—'}</td>
                          <td className="mono muted">{p.port || '—'}{p.container_port ? ` → ${p.container_port}` : ''}</td>
                          <td>
                            {p.last_deploy ? (
                              <div className="env-last">
                                <span>{fmtTime(p.last_deploy.at)}</span>
                                <span className="mono muted small" title={p.last_deploy.image_ref}>
                                  {p.last_deploy.image_ref || '—'}
                                </span>
                              </div>
                            ) : (
                              <span className="muted">—</span>
                            )}
                          </td>
                          <td>
                            <div className="env-row-actions">
                              {p.method === 'helm' && (
                                <>
                                  <button
                                    className="btn ghost tiny"
                                    onClick={() => setDialog({ group: g, project: p, action: 'helm-history' })}
                                  >
                                    历史
                                  </button>
                                  <button
                                    className="btn ghost tiny"
                                    title={canMutate ? 'rolling restart 该 Helm 工作负载' : '打开弹窗；执行需要终审角色'}
                                    onClick={() => setDialog({ group: g, project: p, action: 'rollout-restart' })}
                                  >
                                    重启
                                  </button>
                                </>
                              )}
                              {p.method === 'ssh' && p.container && (
                                <>
                                  <button
                                    className="btn ghost tiny"
                                    onClick={() => setDialog({ group: g, project: p, action: 'docker-logs' })}
                                  >
                                    日志
                                  </button>
                                  <button
                                    className="btn ghost tiny"
                                    title={canMutate ? '重启该 Docker 容器' : '打开弹窗；执行需要终审角色'}
                                    onClick={() => setDialog({ group: g, project: p, action: 'docker-restart' })}
                                  >
                                    重启
                                  </button>
                                </>
                              )}
                              {!((p.method === 'helm') || (p.method === 'ssh' && p.container)) && (
                                <span className="muted small">—</span>
                              )}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {snap && (snap.loading || snap.log || snap.error) && (
                  <div className="env-snapshot">
                    <div className="env-snapshot-head">
                      <strong>主机快照</strong>
                      {snap.error ? (
                        <span className="badge err">{snap.error}</span>
                      ) : (
                        <Badge status={snap.done ? (snap.exit === 0 ? 'success' : 'failed') : 'running'} />
                      )}
                      {snap.log && <span className="muted small">docker ps · k3s nodes/pods/svc/workloads · Helm 目标附 helm list</span>}
                    </div>
                    <pre className="env-log">{snap.log || (snap.error ? '' : '等待远端输出…')}</pre>
                  </div>
                )}

                {audit.length > 0 && (
                  <div className="env-audit">
                    <strong>最近操作</strong>
                    {audit.map((a) => (
                      <div className="env-audit-row" key={a.id}>
                        <span className="muted small">{fmtTime(a.created_at)}</span>
                        <span>{ENV_ACTION_LABEL[a.action] || a.action_label || a.action}</span>
                        <span className="muted small">{a.project_name || a.project_id} · {a.target || '—'}</span>
                        <span className="muted small">{a.actor || '—'}</span>
                        <Badge status={a.status} />
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )
          })}
        </div>
      )}

      {dialog && (
        <EnvActionModal
          group={dialog.group}
          project={dialog.project}
          action={dialog.action}
          role={role}
          onClose={() => setDialog(null)}
          onDone={() => void refreshAudit(dialog.group.host)}
        />
      )}
    </div>
  )
}
