import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentResult, AccessEvent, Deployment, Diagnosis, EnvironmentAction, EnvironmentGroup, FsEntry, Health, KBEntry, LLMConfig, Meta, Overview, Project, Release, ReleasePlan, ReleaseStage, Run, RunLog, ScanCandidate, StageResult, Visits } from '../api'
import { API, Badge, Spinner, ErrorBox, StatCard, ROLE_LABEL, METHOD_LABEL, PROBE_LABEL, targetEnv, envLabel, deployOptions, deployPortFor, targetNeedsPort, releaseStatusLabel, releaseStageShort, fmtTime, fmtNumber, statusClass } from '../shared'

// ---------- Agent / Text2SQL ----------

const AGENT_HISTORY_KEY = 'cicdkit_agent_history'

const AGENT_EXAMPLES = [
  '每个项目最近一次部署的状态和时间',
  '最近 20 条失败的运行，分别是什么项目',
  '最近 7 天有哪些项目部署过',
  '最近 30 天运行失败最多的 5 个项目',
  '当前探测异常的服务有哪些',
  '各部署方式的成功率和数量',
]

function readAgentHistory(): string[] {
  try {
    const raw = localStorage.getItem(AGENT_HISTORY_KEY)
    const arr = raw ? JSON.parse(raw) : []
    return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string' && x.trim()).slice(0, 5) : []
  } catch {
    return []
  }
}

function writeAgentHistory(next: string[]) {
  try {
    localStorage.setItem(AGENT_HISTORY_KEY, JSON.stringify(next.slice(0, 5)))
  } catch {
    /* 隐私模式忽略 */
  }
}

const AGENT_COL_LABEL: Record<string, string> = {
  project_name: '项目',
  name: '项目',
  status: '状态',
  trigger: '触发',
  method: '方式',
  target: '目标',
  primary_target: '主目标',
  cluster: '集群',
  namespace: '命名空间',
  image_ref: '镜像',
  created_at: '时间',
  updated_at: '更新时间',
  duration_sec: '耗时',
  stage_summary: '阶段',
  probe_status: '探测',
  probe_url: '探测地址',
  branch: '分支',
  id: 'ID',
  project_id: '项目 ID',
  n: '数量',
  count: '数量',
}

function agentCell(v: unknown): string {
  if (v === null || v === undefined) return '—'
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

function fmtDurationSec(v: unknown): string {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return '—'
  if (n < 60) return `${Math.round(n)} 秒`
  const m = Math.floor(n / 60)
  const s = Math.round(n % 60)
  return s ? `${m} 分 ${s} 秒` : `${m} 分`
}

function agentValue(col: string, v: unknown) {
  if (v === null || v === undefined || v === '') return <span className="muted">—</span>
  if ((col === 'status' || col === 'probe_status') && typeof v === 'string') {
    return <Badge status={v} />
  }
  if (col === 'created_at' || col === 'updated_at') {
    return <span className="mono small">{fmtTime(String(v))}</span>
  }
  if (col === 'duration_sec') return fmtDurationSec(v)
  const text = agentCell(v)
  if (text.length > 56) {
    return (
      <span className="agent-clip" title={text}>
        {text}
      </span>
    )
  }
  return text
}

export function AgentPage({
  role,
  llmEnabled,
  onOpenLLM,
}: {
  role: string
  llmEnabled?: boolean
  onOpenLLM?: () => void
}) {
  const [question, setQuestion] = useState('')
  const [result, setResult] = useState<AgentResult | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const [showSql, setShowSql] = useState(true)
  const [copied, setCopied] = useState(false)
  const [history, setHistory] = useState<string[]>(() => readAgentHistory())
  const inputRef = useRef<HTMLTextAreaElement | null>(null)

  const ask = async (text?: string) => {
    const q = (text ?? question).trim()
    if (!q) return
    setQuestion(q)
    setLoading(true)
    setError('')
    setCopied(false)
    const started = performance.now()
    try {
      const res = await API.agentQuery(q, role)
      setResult(res)
      setElapsed((performance.now() - started) / 1000)
      setHistory((prev) => {
        const next = [q, ...prev.filter((x) => x !== q)].slice(0, 5)
        writeAgentHistory(next)
        return next
      })
    } catch (e: any) {
      setResult(null)
      setElapsed(0)
      setError(e.message || String(e))
    } finally {
      setLoading(false)
    }
  }

  const clear = () => {
    setQuestion('')
    setResult(null)
    setError('')
    setElapsed(0)
    setCopied(false)
    inputRef.current?.focus()
  }

  const copySql = async () => {
    if (!result?.sql) return
    try {
      await navigator.clipboard.writeText(result.sql)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    } catch {
      setCopied(false)
    }
  }

  const columns = result?.columns?.length
    ? result.columns
    : result && result.rows.length > 0
      ? Object.keys(result.rows[0])
      : []

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Agent · Text2SQL</h1>
          <p className="muted">
            用自然语言查项目 / 运行 / 部署。模型只生成一条受限 SELECT，后端校验后执行，不写库、不触发发布
          </p>
        </div>
        <div className="row wrap">
          {llmEnabled === true ? (
            <span className="chip">LLM 已就绪</span>
          ) : llmEnabled === false ? (
            <span className="chip warn">LLM 未配置</span>
          ) : (
            <span className="chip">LLM 检测中</span>
          )}
          <span className="chip">只读</span>
        </div>
      </div>

      {llmEnabled === false && (
        <div className="notice warn agent-llm-warn">
          <div>
            <strong>LLM 还没启用</strong>
            <p className="small" style={{ margin: '2px 0 0' }}>
              查询需要先配置模型接口，否则只能看到校验失败提示。
            </p>
          </div>
          {onOpenLLM && (
            <button className="btn" onClick={onOpenLLM}>
              去设置
            </button>
          )}
        </div>
      )}

      <section className="panel agent-composer">
        <div className="agent-composer-body">
          <div className="agent-avatar" aria-hidden="true">
            AI
          </div>
          <div className="agent-composer-main">
            <textarea
              ref={inputRef}
              className="input agent-input"
              placeholder="例如：最近 7 天有哪些项目部署过？"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault()
                  ask()
                }
              }}
            />
            <div className="agent-actions">
              <span className="muted small">⌘/Ctrl + Enter 提交 · 每分钟最多 5 次 · 仅生成 SELECT</span>
              <div className="row">
                {(question || result || error) && (
                  <button className="btn ghost" onClick={clear} disabled={loading}>
                    清空
                  </button>
                )}
                <button className="btn primary" onClick={() => ask()} disabled={loading || !question.trim()}>
                  {loading ? (
                    <>
                      <span className="spin" /> 生成中…
                    </>
                  ) : (
                    '查询'
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>

        <div className="agent-suggest">
          <div className="agent-suggest-head">
            <span className="small">示例问题</span>
            <span className="muted small">点击直接查询</span>
          </div>
          <div className="agent-example-grid">
            {AGENT_EXAMPLES.map((x) => (
              <button key={x} className="agent-example" onClick={() => ask(x)} disabled={loading}>
                <span>{x}</span>
                <span className="agent-example-arrow" aria-hidden="true">
                  →
                </span>
              </button>
            ))}
          </div>
          {history.length > 0 && (
            <div className="agent-history">
              <span className="muted small">历史</span>
              {history.map((x) => (
                <button key={x} className="chip" onClick={() => ask(x)} disabled={loading} title={x}>
                  {x.length > 28 ? x.slice(0, 28) + '…' : x}
                </button>
              ))}
            </div>
          )}
        </div>
      </section>

      {error && <ErrorBox error={error} onRetry={() => ask()} />}

      {loading && (
        <section className="panel agent-loading">
          <div className="agent-loading-head">
            <span className="spin" />
            <div>
              <strong>正在生成 SQL 并执行</strong>
              <p className="muted small">模型响应可能需要 10–90 秒，请稍候，不需要刷新页面</p>
            </div>
          </div>
          <div className="agent-skeleton" />
          <div className="agent-skeleton short" />
          <div className="agent-skeleton" />
        </section>
      )}

      {!loading && result && (
        <section className="panel agent-result">
          <div className="panel-head">
            <div className="row">
              <h2>查询结果</h2>
              <span className="chip">{result.count} 行</span>
            </div>
            <span className="muted small">
              {elapsed > 0 ? `耗时 ${elapsed.toFixed(1)} 秒 · ` : ''}
              {result.read_only === false ? '非只读' : '只读'}
            </span>
          </div>
          <div className="agent-result-body">
            <p className="agent-question-line">
              <span className="muted">问题</span>
              {result.question || question}
            </p>
            {result.summary ? (
              <div className="agent-summary">
                <span className="agent-summary-label">AI 总结</span>
                <p>{result.summary}</p>
              </div>
            ) : result.explain ? (
              <p className="muted small agent-explain">{result.explain}</p>
            ) : null}

            <div className="agent-sql">
              <div className="agent-sql-head">
                <span className="mono small">GENERATED SQL</span>
                <div className="row">
                  <button className="btn ghost tiny" onClick={copySql}>
                    {copied ? '已复制' : '复制'}
                  </button>
                  <button className="btn ghost tiny" onClick={() => setShowSql((v) => !v)}>
                    {showSql ? '收起' : '展开'}
                  </button>
                </div>
              </div>
              {showSql && <pre className="mono small">{result.sql}</pre>}
            </div>

            {result.rows.length === 0 || columns.length === 0 ? (
              <div className="empty">查询完成，没有匹配的数据</div>
            ) : (
              <div className="agent-table-wrap">
                <table className="table agent-table">
                  <thead>
                    <tr>
                      {columns.map((c) => (
                        <th key={c}>{AGENT_COL_LABEL[c] || c}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {result.rows.map((row, i) => (
                      <tr key={i}>
                        {columns.map((c) => (
                          <td key={c} className={c === 'id' || c === 'project_id' ? 'mono small' : ''}>
                            {agentValue(c, row[c])}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      )}

      {!result && !error && !loading && (
        <div className="agent-guard">
          <div>
            <strong>只读执行</strong>
            <span>仅允许三张 agent_* 表的单条 SELECT，禁 JOIN / 子查询 / 写操作。</span>
          </div>
          <div>
            <strong>结果可核对</strong>
            <span>每次查询都返回生成 SQL，可展开、复制，再自行验证口径。</span>
          </div>
          <div>
            <strong>受控调用</strong>
            <span>全局每分钟最多 5 次；数据窗口为最近 500 项目 / 300 运行 / 300 部署。</span>
          </div>
        </div>
      )}
    </div>
  )
}
