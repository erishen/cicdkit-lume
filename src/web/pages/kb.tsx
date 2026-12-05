import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentResult, AccessEvent, Deployment, Diagnosis, EnvironmentAction, EnvironmentGroup, FsEntry, Health, KBEntry, LLMConfig, Meta, Overview, Project, Release, ReleasePlan, ReleaseStage, Run, RunLog, ScanCandidate, StageResult, Visits } from '../api'
import { API, Badge, Spinner, ErrorBox, StatCard, ROLE_LABEL, METHOD_LABEL, PROBE_LABEL, targetEnv, envLabel, deployOptions, deployPortFor, targetNeedsPort, releaseStatusLabel, releaseStageShort, fmtTime, fmtNumber, statusClass } from '../shared'

// ---------- 知识库 ----------

// 只读列表 + 删除：BFF 透传上游 /api/kb。新增条目只能通过运行页的「采纳」，
// 所以这里不提供手工新建/编辑，避免前端自己拼一条没有 signature 的记录。
export function KBPage({ role }: { role: string }) {
  const [entries, setEntries] = useState<KBEntry[]>([])
  const [q, setQ] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [removing, setRemoving] = useState('')
  const [openId, setOpenId] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await API.listKb(q.trim() || undefined)
      setEntries(res.entries || [])
      setError('')
    } catch (e: any) {
      setError(e.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [q])

  useEffect(() => {
    load()
  }, [load])

  const remove = async (entry: KBEntry) => {
    if (!entry.id) return
    const label = `${entry.project_name || entry.project_id || entry.id} · ${entry.stage || '—'}`
    if (!window.confirm(`确认从知识库删除「${label}」？删除后同类失败不会再命中这条结论。`)) return
    setRemoving(entry.id)
    setNotice('')
    try {
      await API.removeKb(entry.id, role)
      setEntries((prev) => prev.filter((e) => e.id !== entry.id))
      setNotice('已删除该知识库条目')
    } catch (e: any) {
      setError(e.message || String(e))
    } finally {
      setRemoving('')
    }
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>知识库</h1>
          <p className="muted">已采纳的 AI 诊断，同类失败直接复用；新增只能来自运行页的「采纳」</p>
        </div>
        <div className="row">
          <input
            className="input"
            placeholder="按项目 / 阶段 / 报错过滤…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <button className="btn" onClick={load} disabled={loading}>
            刷新
          </button>
        </div>
      </div>

      {error && <ErrorBox error={error} onRetry={load} />}
      {notice && <div className="notice ok">{notice}</div>}

      {loading && entries.length === 0 ? (
        <Spinner label="正在读取知识库…" />
      ) : entries.length === 0 ? (
        <div className="empty">
          {q.trim()
            ? '没有匹配的条目'
            : '知识库还是空的：在运行页打开失败运行 →「AI 诊断」→「采纳并加入知识库」'}
        </div>
      ) : (
        <>
          <p className="muted small">共 {entries.length} 条，点击行查看完整结论</p>
          <table className="table clickable">
            <thead>
              <tr>
                <th>项目</th>
                <th>阶段</th>
                <th>错误摘要</th>
                <th>采纳次数</th>
                <th>最近采纳</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {entries.map((e, i) => {
                const id = e.id || `kb-${i}`
                const expanded = openId === id
                return (
                  <Fragment key={id}>
                    <tr onClick={() => setOpenId(expanded ? '' : id)}>
                      <td>{e.project_name || e.project_id || '—'}</td>
                      <td className="muted">{e.stage || '—'}</td>
                      <td className="mono small">
                        <span className="kb-excerpt" title={e.error_excerpt || ''}>
                          {e.error_excerpt || '—'}
                        </span>
                      </td>
                      <td className="muted">{e.adopted_count ?? 1}</td>
                      <td className="muted">{fmtTime(e.adopted_at || e.created_at)}</td>
                      <td className="kb-actions">
                        <button
                          className="btn ghost"
                          onClick={(ev) => {
                            ev.stopPropagation()
                            setOpenId(expanded ? '' : id)
                          }}
                        >
                          {expanded ? '收起' : '结论'}
                        </button>
                        <button
                          className="btn danger"
                          disabled={!e.id || removing === e.id}
                          onClick={(ev) => {
                            ev.stopPropagation()
                            remove(e)
                          }}
                        >
                          {removing === e.id ? '删除中…' : '删除'}
                        </button>
                      </td>
                    </tr>
                    {expanded && (
                      <tr>
                        <td colSpan={6} className="kb-detail">
                          <pre>{e.diagnosis || '（没有结论文本）'}</pre>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </>
      )}
    </div>
  )
}
