import { DeployModal } from './deploy-modal'
import { EditProjectModal, NewProjectModal } from './project-modals'
import { ReleaseModal } from './release-modal'
import { RunDrawer } from './runs'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentResult, AccessEvent, Deployment, Diagnosis, EnvironmentAction, EnvironmentGroup, FsEntry, Health, KBEntry, LLMConfig, Meta, Overview, Project, Release, ReleasePlan, ReleaseStage, Run, RunLog, ScanCandidate, StageResult, Visits } from '../api'
import { API, Badge, Spinner, ErrorBox, StatCard, ROLE_LABEL, METHOD_LABEL, PROBE_LABEL, targetEnv, envLabel, deployOptions, deployPortFor, targetNeedsPort, releaseStatusLabel, releaseStageShort, fmtTime, fmtNumber, statusClass } from '../shared'

type Notice = { id: string; kind: 'ok' | 'err'; text: string }

export function ProjectsPage({
  role,
  roleOptions,
  onRoleChange,
}: {
  role: string
  roleOptions: string[]
  onRoleChange: (role: string) => void
}) {
  const [projects, setProjects] = useState<Project[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [q, setQ] = useState('')
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState<Notice | null>(null)
  const [editing, setEditing] = useState<Project | null>(null)
  const [creating, setCreating] = useState(false)
  const [deploying, setDeploying] = useState<{ project: Project; action: 'deploy' | 'pipeline' } | null>(null)
  const [releaseOpen, setReleaseOpen] = useState<{ project: Project; releaseId?: string } | null>(null)
  const [openRun, setOpenRun] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const page = await API.listProjects(undefined, role)
      setProjects(page.projects || [])
    } catch (e: any) {
      setError(e.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [role])

  useEffect(() => {
    load()
  }, [load])

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    if (!needle) return projects
    return projects.filter(
      (p) =>
        p.name.toLowerCase().includes(needle) ||
        (p.repository || '').toLowerCase().includes(needle) ||
        (p.description || '').toLowerCase().includes(needle),
    )
  }, [projects, q])

  const trigger = async (p: Project, action: 'build' | 'validate') => {
    setBusy(p.id + ':' + action)
    setNotice(null)
    try {
      const res: any = await API.action(p.id, action, role)
      const run = res && (res.run || res)
      const runId = run && typeof run === 'object' ? run.id : ''
      const label = action === 'build' ? '构建' : '验证'
      setNotice({
        id: p.id,
        kind: 'ok',
        text: runId ? `${label}已触发，运行 ${runId}` : `${label}已触发`,
      })
      load()
    } catch (e: any) {
      setNotice({ id: p.id, kind: 'err', text: e.message || String(e) })
    } finally {
      setBusy('')
    }
  }

  // 回滚：先拉版本列表让用户选；直接确定 = 上一版，填序号 = 指定历史版本
  const rollback = async (p: Project) => {
    const cur = p.last_deploy
    const opts = deployOptions(p)
    const opt = opts.find((o) => o.name === (cur?.target || '')) || opts[0]
    let port = deployPortFor(opt)
    if (targetNeedsPort(opt) && opt.env === 'prod') {
      const input = window.prompt(`生产环境回滚「${p.name}」需要指定端口（1-65535）`, '')
      if (input === null) return
      port = input.trim()
      if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
        setNotice({ id: p.id, kind: 'err', text: `端口非法：${port || '空'}` })
        return
      }
    }
    setBusy(p.id + ':rollback')
    setNotice(null)
    try {
      const list = await API.deployVersions(p.id, cur?.target || '')
      const versions = list.entries || []
      if (versions.length === 0) {
        setNotice({ id: p.id, kind: 'err', text: '还没有成功发布记录，没有可回滚的版本' })
        return
      }
      const lines = versions
        .map((v, i) => `${i + 1}. ${v.image_ref}${v.image_ref === cur?.image_ref ? '（当前）' : ''}`)
        .join('\n')
      const pick = window.prompt(
        `回滚「${p.name}」到哪一版？\n直接确定 = 上一版，输入序号 = 指定历史版本\n\n${lines}\n\n目标：${
          cur?.target || '默认'
        }`,
        '',
      )
      if (pick === null) return
      const raw = pick.trim()
      let image = ''
      if (raw !== '') {
        const idx = Number(raw)
        const chosen = Number.isFinite(idx) ? versions[idx - 1] : undefined
        if (!chosen) {
          setNotice({ id: p.id, kind: 'err', text: `序号 ${raw} 不在版本列表里` })
          return
        }
        image = chosen.image_ref
      }
      if (!window.confirm(`确认回滚「${p.name}」？\n回滚到：${image || '上一版'}\n角色：${
        ROLE_LABEL[role] || role
      }`)) {
        return
      }
      const res = await API.rollback(p.id, role, {
        target: cur?.target || '',
        image_ref: image,
        port,
        confirm_prod: true,
      })
      setNotice({
        id: p.id,
        kind: 'ok',
        text: `回滚已触发：${res.image_ref || ''}（原 ${res.rolled_back_from || '—'}）${
          res.run_id ? '，运行 ' + res.run_id : ''
        }`,
      })
      load()
    } catch (e: any) {
      setNotice({ id: p.id, kind: 'err', text: e.message || String(e) })
    } finally {
      setBusy('')
    }
  }

  // 补脚手架：先预览，确认后才落盘（已有文件永不覆盖，所以可以放心点）
  const scaffold = async (p: Project) => {
    setBusy(p.id + ':generate')
    setNotice(null)
    try {
      const plan = await API.generate(p.id, false, role)
      if (!plan.needs_any) {
        setNotice({ id: p.id, kind: 'ok', text: 'Dockerfile / 清单都已存在，无需补齐' })
        return
      }
      const files: string[] = []
      if (plan.dockerfile) files.push(plan.dockerfile.path)
      if (plan.manifest) files.push(plan.manifest.path)
      if (!window.confirm(`将为「${p.name}」生成：\n\n${files.join('\n')}\n\n已有文件不会被覆盖。继续？`)) {
        return
      }
      await API.generate(p.id, true, role)
      setNotice({ id: p.id, kind: 'ok', text: `已生成 ${files.length} 个文件` })
      load()
    } catch (e: any) {
      setNotice({ id: p.id, kind: 'err', text: e.message || String(e) })
    } finally {
      setBusy('')
    }
  }

  const remove = async (p: Project) => {
    if (!window.confirm(`删除项目「${p.name}」？\n运行/部署历史会保留，但项目配置不可恢复。`)) return
    setBusy(p.id + ':delete')
    setNotice(null)
    try {
      await API.deleteProject(p.id, role)
      setNotice({ id: p.id, kind: 'ok', text: '项目已删除' })
      load()
    } catch (e: any) {
      setNotice({ id: p.id, kind: 'err', text: e.message || String(e) })
    } finally {
      setBusy('')
    }
  }

  if (loading && projects.length === 0) return <Spinner label="正在读取项目…" />
  if (error) return <ErrorBox error={error} onRetry={load} />

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>项目</h1>
          <p className="muted">
            共 {projects.length} 个，操作角色 {ROLE_LABEL[role] || role}
          </p>
        </div>
        <div className="row">
          <input
            className="input"
            placeholder="按名称 / 仓库过滤…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <button className="btn" onClick={load}>
            刷新
          </button>
          <button className="btn primary" onClick={() => setCreating(true)}>
            新建项目
          </button>
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="empty">没有匹配的项目</div>
      ) : (
        <div className="cards">
          {filtered.map((p) => {
            const last = p.last_deploy
            return (
              <article className="card" key={p.id}>
                <header className="card-head">
                  <div>
                    <h2>{p.name}</h2>
                    <div className="muted small">{p.id}</div>
                  </div>
                  <span className="chip">{METHOD_LABEL[p.deploy?.method || ''] || p.deploy?.method || '未配置'}</span>
                </header>

                {p.description && <p className="card-desc">{p.description}</p>}

                <dl className="meta">
                  <div>
                    <dt>仓库</dt>
                    <dd className="mono">{p.repository || '—'}</dd>
                  </div>
                  <div>
                    <dt>分支</dt>
                    <dd>{p.branch || '—'}</dd>
                  </div>
                  <div>
                    <dt>镜像</dt>
                    <dd className="mono">{p.build?.image_repo || '—'}</dd>
                  </div>
                  <div>
                    <dt>最近发布</dt>
                    <dd>
                      {last ? (
                        <>
                          {fmtTime(last.at)} · {last.target || METHOD_LABEL[last.method || ''] || last.method || '—'}
                        </>
                      ) : (
                        '尚未发布'
                      )}
                    </dd>
                  </div>
                </dl>

                {p.last_release && (
                  <button
                    className="release-mini"
                    onClick={() => setReleaseOpen({ project: p, releaseId: p.last_release?.id })}
                    title="查看整体发布链路"
                  >
                    <span className="release-mini-head">
                      <span className={`chip release-${p.last_release.status}`}>
                        {releaseStatusLabel(p.last_release.status)}
                      </span>
                      <span className="muted small">整体发布链路</span>
                      <span className="release-mini-open">查看 ›</span>
                    </span>
                    <span className="release-mini-stages">
                      {(p.last_release.stages || []).map((s, i) => (
                        <span className={`release-mini-stage ${s.status || 'pending'}`} key={`${s.env}-${s.target}-${i}`}>
                          {releaseStageShort(s)}
                        </span>
                      ))}
                    </span>
                  </button>
                )}

                <div className="row wrap card-actions">
                  <button
                    className="btn"
                    disabled={busy !== ''}
                    onClick={() => trigger(p, 'build')}
                  >
                    {busy === p.id + ':build' ? '构建中…' : '构建'}
                  </button>
                  <button
                    className="btn primary"
                    disabled={busy !== ''}
                    onClick={() => setReleaseOpen({ project: p })}
                  >
                    整体发布
                  </button>
                  <button
                    className="btn"
                    disabled={busy !== ''}
                    onClick={() => setDeploying({ project: p, action: 'deploy' })}
                  >
                    {busy === p.id + ':deploy' ? '发布中…' : '单目标发布'}
                  </button>
                  {p.last_deploy ? (
                    <button
                      className="btn ghost"
                      disabled={busy !== ''}
                      onClick={() => rollback(p)}
                      title="选一版发布回滚（默认上一版）"
                    >
                      {busy === p.id + ':rollback' ? '回滚中…' : '回滚…'}
                    </button>
                  ) : null}
                  <button
                    className="btn"
                    disabled={busy !== ''}
                    onClick={() => setDeploying({ project: p, action: 'pipeline' })}
                  >
                    {busy === p.id + ':pipeline' ? '执行中…' : '流水线'}
                  </button>
                  <button
                    className="btn ghost"
                    disabled={busy !== ''}
                    onClick={() => trigger(p, 'validate')}
                  >
                    {busy === p.id + ':validate' ? '校验中…' : '校验'}
                  </button>
                  <button
                    className="btn ghost"
                    disabled={busy !== ''}
                    onClick={() => scaffold(p)}
                  >
                    {busy === p.id + ':generate' ? '生成中…' : '补脚手架'}
                  </button>
                  <button className="btn ghost" disabled={busy !== ''} onClick={() => setEditing(p)}>
                    编辑
                  </button>
                  <button
                    className="btn ghost"
                    disabled={busy !== ''}
                    onClick={() => remove(p)}
                  >
                    {busy === p.id + ':delete' ? '删除中…' : '删除'}
                  </button>
                </div>

                {notice && notice.id === p.id && (
                  <div className={notice.kind === 'ok' ? 'notice ok' : 'notice err'}>{notice.text}</div>
                )}
              </article>
            )
          })}
        </div>
      )}

      {deploying && (
        <DeployModal
          project={deploying.project}
          action={deploying.action}
          role={role}
          onClose={() => setDeploying(null)}
          onDone={(runId, label) => {
            setDeploying(null)
            setNotice({
              id: deploying.project.id,
              kind: 'ok',
              text: runId ? `${label}已触发，运行 ${runId}` : `${label}已触发`,
            })
            load()
          }}
        />
      )}

      {creating && (
        <NewProjectModal
          role={role}
          onClose={() => setCreating(false)}
          onSaved={(created) => {
            setCreating(false)
            setNotice({ id: created.id, kind: 'ok', text: '项目已创建，接下来可以补部署配置' })
            load()
          }}
        />
      )}

      {releaseOpen && (
        <ReleaseModal
          project={releaseOpen.project}
          role={role}
          roleOptions={roleOptions}
          onRoleChange={onRoleChange}
          initialId={releaseOpen.releaseId}
          onClose={() => {
            setReleaseOpen(null)
            load()
          }}
          onChanged={load}
          onOpenRun={(id) => setOpenRun(id)}
        />
      )}

      {openRun && <RunDrawer runId={openRun} role={role} onClose={() => setOpenRun('')} onChanged={load} />}

      {editing && (
        <EditProjectModal
          project={editing}
          role={role}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setNotice({ id: editing.id, kind: 'ok', text: '项目配置已保存' })
            load()
          }}
        />
      )}
    </div>
  )
}
