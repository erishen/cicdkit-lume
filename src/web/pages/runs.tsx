import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentResult, AccessEvent, Deployment, Diagnosis, EnvironmentAction, EnvironmentGroup, FsEntry, Health, KBEntry, LLMConfig, Meta, Overview, Project, Release, ReleasePlan, ReleaseStage, Run, RunLog, ScanCandidate, StageResult, Visits } from '../api'
import { API, Badge, Spinner, ErrorBox, StatCard, ROLE_LABEL, METHOD_LABEL, PROBE_LABEL, targetEnv, envLabel, deployOptions, deployPortFor, targetNeedsPort, releaseStatusLabel, releaseStageShort, fmtTime, fmtNumber, statusClass } from '../shared'

// ---------- 运行日志抽屉 ----------

export function RunDrawer({
  runId,
  role,
  onClose,
  onChanged,
}: {
  runId: string
  role: string
  onClose: () => void
  onChanged?: () => void
}) {
  const [detail, setDetail] = useState<Run | null>(null)
  const [logText, setLogText] = useState('')
  const [status, setStatus] = useState('')
  const [stages, setStages] = useState<StageResult[]>([])
  const [probe, setProbe] = useState<RunLog['probe']>(undefined)
  const [error, setError] = useState('')
  const [canceling, setCanceling] = useState(false)
  const [showDiag, setShowDiag] = useState(false)
  const [logNote, setLogNote] = useState('')
  const fromRef = useRef(0)
  const preRef = useRef<HTMLPreElement | null>(null)

  useEffect(() => {
    let alive = true
    let timer: number | undefined
    fromRef.current = 0
    setLogText('')
    setError('')

    API.run(runId)
      .then((r) => {
        if (!alive) return
        setDetail(r)
        setStatus(r.status)
        setStages(r.stages || [])
      })
      .catch(() => {
        /* 日志接口会带 status/stages，详情失败不阻断 */
      })

    const tick = async () => {
      try {
        const d = await API.runLog(runId, fromRef.current)
        if (!alive) return
        if (d.reset) {
          setLogText(d.log || '')
        } else {
          setLogText((prev) => prev + (d.log || ''))
        }
        fromRef.current = d.log_len || 0
        setLogNote(d.log_note || '')
        setStatus(d.status || '')
        if (d.stages) setStages(d.stages)
        setProbe(d.probe)
        if (d.status === 'running' || d.status === 'queued') {
          timer = window.setTimeout(tick, 1500)
        } else if (onChanged) {
          onChanged()
        }
      } catch (e: any) {
        if (alive) setError(e.message || String(e))
      }
    }
    tick()

    return () => {
      alive = false
      if (timer) window.clearTimeout(timer)
    }
  }, [runId])

  useEffect(() => {
    const el = preRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [logText])

  const cancel = async () => {
    if (!window.confirm('确认取消这次运行？')) return
    setCanceling(true)
    try {
      await API.cancelRun(runId, role)
    } catch (e: any) {
      setError(e.message || String(e))
    } finally {
      setCanceling(false)
    }
  }

  const active = status === 'running' || status === 'queued'

  return (
    <div className="drawer-mask" onClick={onClose}>
      <aside className="drawer" onClick={(e) => e.stopPropagation()}>
        <header className="drawer-head">
          <div>
            <h2>{detail?.project_name || detail?.project_id || '运行'}</h2>
            <div className="muted small mono">{runId}</div>
          </div>
          <div className="row">
            <Badge status={status} />
            {status === 'failed' && !showDiag && (
              <button className="btn" onClick={() => setShowDiag(true)}>
                AI 诊断
              </button>
            )}
            {active && (
              <button className="btn danger" onClick={cancel} disabled={canceling}>
                {canceling ? '取消中…' : '取消'}
              </button>
            )}
            <button className="btn ghost" onClick={onClose}>
              关闭
            </button>
          </div>
        </header>

        <div className="drawer-meta">
          <span>触发：{detail?.trigger === 'webhook' ? 'Webhook' : '手动'}</span>
          <span>镜像：{detail?.image_ref || '—'}</span>
          <span>开始：{fmtTime(detail?.created_at)}</span>
          {probe && <span>探测：{PROBE_LABEL[probe.status || ''] || probe.status} {probe.status_code ? `(${probe.status_code})` : ''}</span>}
        </div>

        {stages.length > 0 && (
          <div className="stages">
            {stages.map((s, i) => (
              <div className="stage" key={`${s.name || 'stage'}-${i}`}>
                <Badge status={s.status} />
                <span>{s.name || `阶段 ${i + 1}`}</span>
              </div>
            ))}
          </div>
        )}

        {error && <div className="notice err">{error}</div>}

        {showDiag && <DiagnosePanel runId={runId} role={role} onClose={() => setShowDiag(false)} />}

        {logNote && <div className="notice warn">{logNote}</div>}
        <pre className="log" ref={preRef}>
          {logText || '（日志为空：运行可能尚未开始，或上游历史记录没有日志）'}
        </pre>
      </aside>
    </div>
  )
}

// ---------- AI 故障诊断（可选 LLM：配置与模型调用都在上游 cicdkit） ----------

type DiagState =
  | { kind: 'loading' }
  | { kind: 'error'; error: string }
  | {
      kind: 'done'
      analysis: string
      cached: boolean
      cachedFromKb: boolean
      adopted: boolean
      rejected: boolean
      similar: KBEntry[]
    }

// 挂载即发起诊断：模型调用有成本，所以只在用户显式点「AI 诊断」后渲染。
function DiagnosePanel({ runId, role, onClose }: { runId: string; role: string; onClose: () => void }) {
  const [state, setState] = useState<DiagState>({ kind: 'loading' })
  const [acting, setActing] = useState(false)

  useEffect(() => {
    let alive = true
    API.diagnoseRun(runId, role)
      .then((d: Diagnosis) => {
        if (!alive) return
        setState({
          kind: 'done',
          analysis: d.analysis || '',
          cached: !!d.cached,
          cachedFromKb: !!d.cached_from_kb,
          adopted: !!d.adopted,
          rejected: !!d.rejected,
          similar: Array.isArray(d.similar) ? d.similar : [],
        })
      })
      .catch((e: any) => {
        if (alive) setState({ kind: 'error', error: e.message || String(e) })
      })
    return () => {
      alive = false
    }
  }, [runId])

  const adopt = async (value: boolean) => {
    setActing(true)
    try {
      const res = await API.adoptDiagnosis(runId, value, role)
      setState((prev) =>
        prev.kind === 'done' ? { ...prev, adopted: !!res.adopted, rejected: !!res.rejected } : prev,
      )
    } catch (e: any) {
      setState({ kind: 'error', error: e.message || String(e) })
    } finally {
      setActing(false)
    }
  }

  return (
    <section className="diag">
      <div className="diag-head">
        <strong>
          AI 故障诊断
          {state.kind === 'done' && state.cached
            ? state.cachedFromKb
              ? '（复用知识库）'
              : '（缓存）'
            : ''}
        </strong>
        <button className="btn ghost" onClick={onClose}>
          收起
        </button>
      </div>
      <div className="diag-body">
        {state.kind === 'loading' && (
          <div className="empty">
            <span className="spin" /> 正在分析失败日志，请稍候…
          </div>
        )}
        {state.kind === 'error' && (
          <div className="notice err">
            <strong>诊断失败：</strong>
            <div>{state.error}</div>
            <div className="muted small">
              检查「LLM 设置」里的 Base URL / API Key / Model 是否已填写并启用；或确认该运行确实处于失败状态。
            </div>
          </div>
        )}
        {state.kind === 'done' && (
          <>
            {state.cachedFromKb && (
              <div className="muted small">
                📚 本次直接复用知识库中已采纳的同类结论，未调用模型。
              </div>
            )}
            {state.cached && !state.cachedFromKb && (
              <div className="muted small">⚡ 本次为缓存结果，未重新调用模型。</div>
            )}
            <pre className="diag-result">{state.analysis || '（模型没有返回内容）'}</pre>
            <div className="row wrap">
              {state.adopted ? (
                <span className="chip">✓ 已采纳到知识库</span>
              ) : (
                <>
                  <button className="btn primary" disabled={acting} onClick={() => adopt(true)}>
                    ✓ 采纳并加入知识库
                  </button>
                  <button className="btn ghost" disabled={acting} onClick={() => adopt(false)}>
                    ✗ 不采纳
                  </button>
                </>
              )}
              {state.rejected && !state.adopted && (
                <span className="muted small">已标记为不采纳</span>
              )}
            </div>
            {state.similar.length > 0 && (
              <div className="diag-similar">
                <div className="muted small">知识库历史同类诊断 {state.similar.length} 条</div>
                {state.similar.map((e, i) => (
                  <div className="diag-similar-item" key={e.id || i}>
                    <div className="muted small">
                      {e.project_name || '未知项目'} · {e.stage || '—'} · 采纳 {e.adopted_count || 0} 次
                    </div>
                    {e.error_excerpt && <div className="mono small">{e.error_excerpt}</div>}
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  )
}

// ---------- LLM 设置 ----------

// 配置实际保存在上游 data/llm.json，这里只是编辑它；写入 / 测试连接需要
// 顶栏角色是「终审」，否则后端 403（防访客把 BaseURL 指向自己的地址）。
export function LLMSettings({
  role,
  onClose,
  onSaved,
}: {
  role: string
  onClose: () => void
  onSaved: () => void
}) {
  const [enabled, setEnabled] = useState(false)
  const [baseUrl, setBaseUrl] = useState('')
  const [model, setModel] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [system, setSystem] = useState('')
  const [keySet, setKeySet] = useState(false)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)

  useEffect(() => {
    API.llmConfig()
      .then((c: LLMConfig) => {
        setEnabled(!!c.enabled)
        setBaseUrl(c.base_url || '')
        setModel(c.model || '')
        setSystem(c.system || c.default_system || '')
        setKeySet(!!c.api_key_set)
      })
      .catch((e: any) => setNotice({ ok: false, text: '读取配置失败：' + (e.message || e) }))
      .finally(() => setLoading(false))
  }, [])

  // 空 api_key 表示「沿用已存的值」：GET 从不回明文，用户不填就不改。
  const payload = () => {
    const out: Record<string, unknown> = { enabled, base_url: baseUrl, model, system }
    if (apiKey.trim() !== '') out.api_key = apiKey
    return out
  }

  const test = async () => {
    setTesting(true)
    setNotice(null)
    try {
      const res = await API.testLlm(payload(), role)
      setNotice({
        ok: true,
        text: '连接成功' + (res.reply ? `：模型回包「${res.reply}」` : ''),
      })
    } catch (e: any) {
      setNotice({ ok: false, text: e.message || String(e) })
    } finally {
      setTesting(false)
    }
  }

  const save = async () => {
    setSaving(true)
    setNotice(null)
    try {
      const saved = await API.saveLlmConfig(payload(), role)
      setKeySet(!!saved.api_key_set)
      setApiKey('')
      onSaved()
      onClose()
    } catch (e: any) {
      setNotice({ ok: false, text: e.message || String(e) })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>LLM 设置 · AI 故障诊断</h3>
          <button className="btn ghost" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="modal-body">
          <p className="muted small" style={{ margin: 0 }}>
            可选功能：构建 / 部署失败时，把失败阶段日志发给兼容 OpenAI 的对话接口，返回中文根因与修复建议。
            配置保存在上游 cicdkit 的 <code>data/llm.json</code>（权限 0600），API Key 不会回传到浏览器；
            日志外发前由上游把 IP / 主机名 / 本地路径替换为占位符。
          </p>
          {loading ? (
            <div className="empty">
              <span className="spin" /> 读取配置…
            </div>
          ) : (
            <>
              <label className="chk-row">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled(e.target.checked)}
                />
                <span>启用 AI 诊断</span>
              </label>
              <label className="fld">
                <span>Base URL（OpenAI 兼容，以 /v1 结尾）</span>
                <input
                  className="input"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="https://api.openai.com/v1"
                />
              </label>
              <label className="fld">
                <span>API Key{keySet ? '（已设置，留空保持不变）' : ''}</span>
                <input
                  className="input"
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={keySet ? '•••••••• 不更改请留空' : 'sk-...'}
                />
              </label>
              <label className="fld">
                <span>Model</span>
                <input
                  className="input"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder="gpt-4o-mini / deepseek-chat / auto"
                />
              </label>
              <label className="fld">
                <span>系统提示词（留空则使用上游内置模板）</span>
                <textarea
                  className="input"
                  rows={10}
                  value={system}
                  onChange={(e) => setSystem(e.target.value)}
                />
              </label>
              {role !== 'human_admin' && (
                <div className="notice err">
                  保存 / 测试连接需要把顶栏角色切到「终审」（?role=human_admin）：这一层能改 Base URL
                  并使用已存密钥，不能让任意访客把密钥指向自己的地址。
                </div>
              )}
              {notice && (
                <div className={notice.ok ? 'notice ok' : 'notice err'}>{notice.text}</div>
              )}
            </>
          )}
        </div>
        <div className="modal-foot">
          <button className="btn ghost" onClick={onClose} disabled={saving || testing}>
            取消
          </button>
          <button
            className="btn"
            onClick={test}
            disabled={loading || saving || testing || !baseUrl || !model}
          >
            {testing ? '测试中…' : '测试连接'}
          </button>
          <button className="btn primary" onClick={save} disabled={loading || saving}>
            {saving ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ---------- 运行 ----------

export function RunsPage({ role }: { role: string }) {
  const [runs, setRuns] = useState<Run[]>([])
  const [projects, setProjects] = useState<Project[]>([])
  const [projectId, setProjectId] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [openRun, setOpenRun] = useState('')
  // 归档：被保留策略收走的运行，可以在这里恢复（服务端不删，只搬走）
  const [archive, setArchive] = useState<
    { id: string; project_name: string; status: string; image_ref: string; archived_ts: number; log_archived: boolean }[]
  >([])
  const [showArchive, setShowArchive] = useState(false)

  const load = useCallback(async () => {
    try {
      const page = await API.listRuns({ project_id: projectId || undefined, limit: 100 })
      setRuns(page.runs || [])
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

  useEffect(() => {
    API.listArchive()
      .then((a) => setArchive(a.entries || []))
      .catch(() => setArchive([]))
  }, [runs.length])

  const restore = async (id: string) => {
    try {
      const r = await API.restoreRun(id, role)
      setArchive((prev) => prev.filter((x) => x.id !== id))
      setError(`已恢复 ${id}（日志 ${r.log_bytes} 字节）`)
      load()
    } catch (e: any) {
      setError(e.message || String(e))
    }
  }

  // 有活动运行时自动刷新列表。
  useEffect(() => {
    if (!runs.some((r) => r.status === 'running' || r.status === 'queued')) return
    const t = window.setInterval(() => { if (!document.hidden) load() }, 4000)
    return () => window.clearInterval(t)
  }, [runs, load])

  if (loading && runs.length === 0) return <Spinner label="正在读取运行记录…" />

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>运行</h1>
          <p className="muted">最近 100 条运行记录，点击行查看阶段与实时日志</p>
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
          {archive.length > 0 ? (
            <button className="btn ghost" onClick={() => setShowArchive((v: boolean) => !v)}>
              {showArchive ? '收起归档' : `归档 ${archive.length}`}
            </button>
          ) : null}
        </div>
      </div>

      {error && <ErrorBox error={error} onRetry={load} />}

      {showArchive && archive.length > 0 ? (
        <div className="card" style={{ marginBottom: 16 }}>
          <p className="muted small">
            以下运行因超过保留条数（CICD_RUN_KEEP）被归档，按「恢复」可以连日志一起回到列表。
          </p>
          <table className="table">
            <thead>
              <tr>
                <th>项目</th>
                <th>状态</th>
                <th>镜像</th>
                <th>归档时间</th>
                <th>日志</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {archive.map((a) => (
                <tr key={a.id}>
                  <td>{a.project_name || '—'}</td>
                  <td><Badge status={a.status} /></td>
                  <td className="mono muted">{a.image_ref || '—'}</td>
                  <td className="muted">{fmtTime(a.archived_ts ? new Date(a.archived_ts * 1000).toISOString() : '')}</td>
                  <td className="muted small">{a.log_archived ? '已归档' : '未归档'}</td>
                  <td>
                    <button className="btn ghost" onClick={() => restore(a.id)}>
                      恢复
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {runs.length === 0 ? (
        <div className="empty">没有运行记录</div>
      ) : (
        <table className="table clickable">
          <thead>
            <tr>
              <th>项目</th>
              <th>状态</th>
              <th>触发</th>
              <th>镜像 tag</th>
              <th>开始</th>
              <th>结束</th>
            </tr>
          </thead>
          <tbody>
            {runs.map((r) => (
              <tr key={r.id} onClick={() => setOpenRun(r.id)}>
                <td>{r.project_name || r.project_id}</td>
                <td><Badge status={r.status} /></td>
                <td className="muted">{r.trigger === 'webhook' ? 'Webhook' : '手动'}</td>
                <td className="mono muted">{r.image_tag || '—'}</td>
                <td className="muted">{fmtTime(r.created_at)}</td>
                <td className="muted">{fmtTime(r.ended_at)}</td>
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
