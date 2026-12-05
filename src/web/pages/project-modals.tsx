import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentResult, AccessEvent, Deployment, Diagnosis, EnvironmentAction, EnvironmentGroup, FsEntry, Health, KBEntry, LLMConfig, Meta, Overview, Project, Release, ReleasePlan, ReleaseStage, Run, RunLog, ScanCandidate, StageResult, Visits } from '../api'
import { API, Badge, Spinner, ErrorBox, StatCard, ROLE_LABEL, METHOD_LABEL, PROBE_LABEL, targetEnv, envLabel, deployOptions, deployPortFor, targetNeedsPort, releaseStatusLabel, releaseStageShort, fmtTime, fmtNumber, statusClass } from '../shared'

// ---------- 服务器目录选择器 ----------

// 浏览器拿不到服务器上的真实路径，只能让上游在自己的 FS_ROOTS 范围内列目录。
// 这就是「构建上下文不存在」那类失败的根源：旧流程靠手打绝对路径。
function parentDir(p: string): string {
  const s = p.replace(/\/+$/, '')
  const i = s.lastIndexOf('/')
  return i <= 0 ? '/' : s.slice(0, i)
}

function joinDir(base: string, name: string): string {
  const b = base.replace(/\/+$/, '')
  return b === '' ? '/' + name : b + '/' + name
}

function DirPicker({
  role,
  initial,
  onPick,
  onClose,
}: {
  role: string
  initial?: string
  onPick: (dir: string) => void
  onClose: () => void
}) {
  const [roots, setRoots] = useState<string[]>([])
  const [dir, setDir] = useState('')
  const [entries, setEntries] = useState<FsEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const loadDir = useCallback(
    async (target: string) => {
      if (!target) return
      setLoading(true)
      setError('')
      try {
        const res = await API.fsList(target, role)
        setDir(res.dir || target)
        setEntries(res.entries || [])
      } catch (e: any) {
        setError(e.message || String(e))
        setEntries([])
      } finally {
        setLoading(false)
      }
    },
    [role],
  )

  const go = (target: string) => {
    setDir(target)
    loadDir(target)
  }

  useEffect(() => {
    let alive = true
    API.fsRoots(role)
      .then((r) => {
        if (!alive) return
        const list = r.roots || []
        setRoots(list)
        const start = initial && initial.trim() ? initial.trim() : list[0] || ''
        if (start) {
          setDir(start)
          loadDir(start)
        } else {
          setLoading(false)
        }
      })
      .catch((e: any) => {
        if (!alive) return
        setError(e.message || String(e))
        setLoading(false)
      })
    return () => {
      alive = false
    }
    // initial 只在打开弹窗时决定起点，之后由用户导航
  }, [role, loadDir])

  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>选择服务器目录</h3>
          <button className="btn ghost" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="modal-body">
          <p className="muted small" style={{ margin: 0 }}>
            这里列的是 <strong>CICDKit 所在机器</strong>的目录，不是运行浏览器的那台。
            只能浏览上游配置的允许根目录（<code>FS_ROOTS</code>）。
          </p>

          {roots.length > 0 && (
            <div className="fs-roots">
              {roots.map((r) => (
                <button
                  key={r}
                  className={dir === r || dir.startsWith(r.replace(/\/+$/, '') + '/') ? 'chip on' : 'chip'}
                  onClick={() => go(r)}
                  title={r}
                >
                  {r}
                </button>
              ))}
            </div>
          )}

          <div className="fs-path">
            <button className="btn ghost" disabled={!dir || dir === '/'} onClick={() => go(parentDir(dir))}>
              上一级
            </button>
            <code className="mono">{dir || '—'}</code>
            <button className="btn primary" disabled={!dir} onClick={() => onPick(dir)}>
              选择此目录
            </button>
          </div>

          {error && <div className="notice err">{error}</div>}

          {loading ? (
            <div className="empty">
              <span className="spin" /> 读取目录…
            </div>
          ) : (
            <div className="fs-list">
              {entries.length === 0 ? (
                <div className="empty">这个目录是空的</div>
              ) : (
                entries.map((e) => (
                  <div
                    key={e.name}
                    className={e.is_dir ? 'fs-item' : 'fs-item file'}
                    title={joinDir(dir, e.name)}
                    onClick={() => {
                      if (e.is_dir) go(joinDir(dir, e.name))
                    }}
                  >
                    <span className="fs-icon">{e.is_dir ? '📁' : '📄'}</span>
                    <span className="mono">{e.name}</span>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
        <div className="modal-foot">
          <button className="btn ghost" onClick={onClose}>
            取消
          </button>
        </div>
      </div>
    </div>
  )
}

// ---------- 编辑项目配置 ----------

// 上游 PUT /api/projects/:id 是整份替换：这里从 getProject 读完整对象，
// 只改表单覆盖的字段，再整份写回，避免把 targets / probe 清空。
// 保存要求顶栏角色是「终审」（?role=human_admin）。
// ---------- 新建项目 ----------
//
// 取代 cicdkit 之后，新增项目必须从界面走（原来靠 cicdkit 的「采纳诊断」顺带建项目）。
// 表单只覆盖必填项：其余字段（build_args / helm_values / targets）留给「编辑」补。
// 「扫描」把工作目录里像项目的目录列出来，点一下就把路径填好——手打绝对路径是
// 「构建上下文不存在」这类失败的头号来源。
export function NewProjectModal({
  role,
  onClose,
  onSaved,
}: {
  role: string
  onClose: () => void
  onSaved: (created: Project) => void
}) {
  const [name, setName] = useState('')
  const [pid, setPid] = useState('')
  const [repo, setRepo] = useState('')
  const [context, setContext] = useState('')
  const [dockerfile, setDockerfile] = useState('')
  const [imageRepo, setImageRepo] = useState('')
  const [push, setPush] = useState(false)
  const [method, setMethod] = useState('ssh')
  const [ns, setNs] = useState('')
  const [deployment, setDeployment] = useState('')
  const [container, setContainer] = useState('')
  const [sshHost, setSshHost] = useState('')
  const [sshUser, setSshUser] = useState('')
  const [sshContainer, setSshContainer] = useState('')
  const [probePort, setProbePort] = useState('')
  const [containerPort, setContainerPort] = useState('')
  const [candidates, setCandidates] = useState<ScanCandidate[]>([])
  const [scanning, setScanning] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let alive = true
    setScanning(true)
    API.scanProjects('', role)
      .then((r) => {
        if (alive) setCandidates((r.candidates || []).filter((c) => !c.exists))
      })
      .catch(() => {
        // 扫描失败不影响手工填写，静默即可（角色不够时也是这里）
      })
      .finally(() => {
        if (alive) setScanning(false)
      })
    return () => {
      alive = false
    }
  }, [role])

  const pick = (c: ScanCandidate) => {
    setName(c.name)
    setPid(c.id)
    setContext(c.path)
    setImageRepo(c.id)
    if (c.dockerfile) setDockerfile(c.dockerfile)
    if (!sshContainer) setSshContainer(c.id)
    if (!container) setContainer('app')
  }

  const save = async () => {
    if (!name.trim()) {
      setError('名称必填')
      return
    }
    setSaving(true)
    setError('')
    try {
      const project: Project = {
        id: pid.trim(),
        name: name.trim(),
        repository: repo.trim(),
        build: {
          context: context.trim(),
          dockerfile: dockerfile.trim(),
          image_repo: imageRepo.trim(),
          tag_strategy: 'timestamp',
          push,
        },
        deploy:
          method === 'ssh'
            ? {
                method,
                ssh_host: sshHost.trim(),
                ssh_user: sshUser.trim(),
                ssh_container: sshContainer.trim(),
                ssh_probe_port: probePort.trim(),
                ssh_container_port: containerPort.trim(),
              }
            : method === 'kubectl-apply' || method === 'kubectl-set-image' || method === 'helm'
              ? { method, namespace: ns.trim(), deployment: deployment.trim(), container: container.trim() }
              : { method },
      }
      const created = await API.createProject(project, role)
      onSaved(created)
    } catch (e: any) {
      setError(e.message || String(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>新建项目</h3>
          <button className="btn ghost" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="modal-body">
          {candidates.length > 0 && (
            <div className="fld">
              <span>工作目录里的候选（点一下自动填路径）</span>
              <div className="row wrap">
                {candidates.map((c) => (
                  <button key={c.id} className="btn ghost" type="button" onClick={() => pick(c)}>
                    {c.name}
                    {c.has_manifests ? ' · 有部署目录' : ''}
                  </button>
                ))}
              </div>
              <span className="muted small">
                {scanning ? '扫描中…' : '只列出带 Dockerfile 或 deploy/ chart/ k8s/ 的目录'}
              </span>
            </div>
          )}

          <div className="row wrap">
            <label className="fld grow">
              <span>名称</span>
              <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            <label className="fld">
              <span>ID（留空自动生成）</span>
              <input
                className="input mono"
                value={pid}
                onChange={(e) => setPid(e.target.value)}
                placeholder="会出现在容器名与运行 ID 里"
              />
            </label>
          </div>

          <label className="fld">
            <span>仓库</span>
            <input className="input mono" value={repo} onChange={(e) => setRepo(e.target.value)} />
          </label>

          <label className="fld">
            <span>构建上下文（绝对路径）</span>
            <input
              className="input mono"
              value={context}
              onChange={(e) => setContext(e.target.value)}
              placeholder="/绝对/路径"
            />
          </label>

          <label className="fld">
            <span>Dockerfile</span>
            <input
              className="input mono"
              value={dockerfile}
              onChange={(e) => setDockerfile(e.target.value)}
              placeholder="Dockerfile"
            />
          </label>

          <div className="row wrap">
            <label className="fld grow">
              <span>镜像仓库</span>
              <input
                className="input mono"
                value={imageRepo}
                onChange={(e) => setImageRepo(e.target.value)}
                placeholder="registry/ns/name"
              />
            </label>
            <label className="fld">
              <span>部署方式</span>
              <select className="input" value={method} onChange={(e) => setMethod(e.target.value)}>
                {Object.entries(METHOD_LABEL).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <label className="chk-row">
            <input type="checkbox" checked={push} onChange={(e) => setPush(e.target.checked)} />
            <span>构建后推送镜像</span>
          </label>

          {method === 'ssh' && (
            <div className="row wrap">
              <label className="fld grow">
                <span>SSH 主机</span>
                <input className="input mono" value={sshHost} onChange={(e) => setSshHost(e.target.value)} />
              </label>
              <label className="fld">
                <span>SSH 用户</span>
                <input
                  className="input"
                  value={sshUser}
                  onChange={(e) => setSshUser(e.target.value)}
                  placeholder="留空用 CICD_SSH_USER"
                />
              </label>
              <label className="fld">
                <span>容器名</span>
                <input className="input" value={sshContainer} onChange={(e) => setSshContainer(e.target.value)} />
              </label>
              <label className="fld">
                <span>宿主端口</span>
                <input className="input" value={probePort} onChange={(e) => setProbePort(e.target.value)} />
              </label>
              <label className="fld">
                <span>容器端口</span>
                <input className="input" value={containerPort} onChange={(e) => setContainerPort(e.target.value)} />
              </label>
            </div>
          )}

          {(method === 'kubectl-apply' || method === 'kubectl-set-image' || method === 'helm') && (
            <div className="row wrap">
              <label className="fld">
                <span>命名空间</span>
                <input className="input" value={ns} onChange={(e) => setNs(e.target.value)} />
              </label>
              <label className="fld grow">
                <span>Deployment</span>
                <input className="input" value={deployment} onChange={(e) => setDeployment(e.target.value)} />
              </label>
              <label className="fld">
                <span>容器</span>
                <input className="input" value={container} onChange={(e) => setContainer(e.target.value)} />
              </label>
            </div>
          )}

          {error && <div className="notice err">{error}</div>}
          <span className="muted small">
            新建需要 human_admin 角色；创建后可到「编辑」补 build_args / targets / helm 参数。
          </span>
        </div>
        <div className="modal-foot">
          <button className="btn ghost" onClick={onClose}>
            取消
          </button>
          <button className="btn primary" disabled={saving} onClick={save}>
            {saving ? '创建中…' : '创建'}
          </button>
        </div>
      </div>
    </div>
  )
}

export function EditProjectModal({
  project,
  role,
  onClose,
  onSaved,
}: {
  project: Project
  role: string
  onClose: () => void
  onSaved: () => void
}) {
  const [draft, setDraft] = useState<Project | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [picking, setPicking] = useState(false)

  useEffect(() => {
    let alive = true
    API.getProject(project.id, role)
      .then((p) => {
        if (alive) setDraft(p)
      })
      .catch((e: any) => {
        if (alive) setError(e.message || String(e))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [project.id, role])

  const patch = (next: Partial<Project>) => setDraft((d) => (d ? { ...d, ...next } : d))
  const patchBuild = (next: Partial<NonNullable<Project['build']>>) =>
    setDraft((d) => (d ? { ...d, build: { ...(d.build || {}), ...next } } : d))

  const save = async () => {
    if (!draft) return
    setSaving(true)
    setError('')
    try {
      await API.updateProject(draft.id, draft, role)
      onSaved()
      onClose()
    } catch (e: any) {
      setError(e.message || String(e))
    } finally {
      setSaving(false)
    }
  }

  const build: NonNullable<Project['build']> = draft?.build || {}

  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>编辑项目 · {draft?.name || project.name}</h3>
          <button className="btn ghost" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="modal-body">
          {loading ? (
            <div className="empty">
              <span className="spin" /> 读取项目配置…
            </div>
          ) : !draft ? (
            <div className="notice err">{error || '无法读取该项目'}</div>
          ) : (
            <>
              <label className="fld">
                <span>名称</span>
                <input className="input" value={draft.name || ''} onChange={(e) => patch({ name: e.target.value })} />
              </label>
              <label className="fld">
                <span>描述</span>
                <input
                  className="input"
                  value={draft.description || ''}
                  onChange={(e) => patch({ description: e.target.value })}
                />
              </label>
              <div className="row wrap">
                <label className="fld grow">
                  <span>仓库</span>
                  <input
                    className="input mono"
                    value={draft.repository || ''}
                    onChange={(e) => patch({ repository: e.target.value })}
                  />
                </label>
                <label className="fld">
                  <span>分支</span>
                  <input className="input" value={draft.branch || ''} onChange={(e) => patch({ branch: e.target.value })} />
                </label>
              </div>

              <div className="row wrap">
                <label className="fld grow">
                  <span>镜像仓库</span>
                  <input
                    className="input mono"
                    value={build.image_repo || ''}
                    onChange={(e) => patchBuild({ image_repo: e.target.value })}
                  />
                </label>
                <label className="fld">
                  <span>tag 策略</span>
                  <input
                    className="input"
                    value={build.tag_strategy || ''}
                    onChange={(e) => patchBuild({ tag_strategy: e.target.value })}
                    placeholder="timestamp / git-sha"
                  />
                </label>
              </div>

              <label className="fld">
                <span>构建上下文（服务器绝对路径）</span>
                <div className="row">
                  <input
                    className="input mono grow"
                    value={build.context || ''}
                    onChange={(e) => patchBuild({ context: e.target.value })}
                    placeholder="/绝对/路径"
                  />
                  <button className="btn" type="button" onClick={() => setPicking(true)}>
                    浏览目录
                  </button>
                </div>
                <span className="muted small">
                  路径写错会直接失败在「构建上下文不存在」；用「浏览目录」从上游机器的允许根目录里选。
                </span>
              </label>

              <label className="fld">
                <span>Dockerfile（相对上下文或绝对路径）</span>
                <input
                  className="input mono"
                  value={build.dockerfile || ''}
                  onChange={(e) => patchBuild({ dockerfile: e.target.value })}
                  placeholder="Dockerfile"
                />
              </label>

              <label className="chk-row">
                <input
                  type="checkbox"
                  checked={!!build.push}
                  onChange={(e) => patchBuild({ push: e.target.checked })}
                />
                <span>构建后推送镜像</span>
              </label>

              {role !== 'human_admin' && (
                <div className="notice err">
                  保存需要把顶栏角色切到「终审」（?role=human_admin）：项目配置决定构建从哪里取上下文、往哪里发布。
                </div>
              )}
              {error && <div className="notice err">{error}</div>}
            </>
          )}
        </div>
        <div className="modal-foot">
          <button className="btn ghost" onClick={onClose} disabled={saving}>
            取消
          </button>
          <button className="btn primary" onClick={save} disabled={loading || saving || !draft}>
            {saving ? '保存中…' : '保存'}
          </button>
        </div>
      </div>

      {/* 目录选择器嵌在编辑弹窗的遮罩里：拦掉冒泡，否则点它会把编辑框一起关掉 */}
      {picking && draft && (
        <div onClick={(e) => e.stopPropagation()}>
          <DirPicker
            role={role}
            initial={build.context}
            onPick={(dir) => {
              patchBuild({ context: dir })
              setPicking(false)
            }}
            onClose={() => setPicking(false)}
          />
        </div>
      )}
    </div>
  )
}
