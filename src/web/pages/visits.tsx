import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentResult, AccessEvent, Deployment, Diagnosis, EnvironmentAction, EnvironmentGroup, FsEntry, Health, KBEntry, LLMConfig, Meta, Overview, Project, Release, ReleasePlan, ReleaseStage, Run, RunLog, ScanCandidate, StageResult, Visits } from '../api'
import { API, Badge, Spinner, ErrorBox, StatCard, ROLE_LABEL, METHOD_LABEL, PROBE_LABEL, targetEnv, envLabel, deployOptions, deployPortFor, targetNeedsPort, releaseStatusLabel, releaseStageShort, fmtTime, fmtNumber, statusClass } from '../shared'

// ---------- 访客统计 ----------
//
// 数据来自各站点自己的访客接口（标准 /api/visits?pin= 或项目级 visits 配置），
// 控制面只做代理、不落库。三类状态：
//   configured:false           没配公网域名/PIN → 这一页不显示该站点
//   configured:true, online:false 站点不可达/业务错误 → 断线卡片 + 原因
//   configured:true, online:true  正常数据（总访问/今日/UV/近 7 天/最近访客）
// 读这个接口需要 human_admin（project-visits 资源），所以请求必须带当前角色，
// 否则会被 403，前端会误判成「未配置」而整块消失。

type VisitsState = 'loading' | 'online' | 'offline' | 'error' | 'unconfigured'

type VisitDay = { d?: string; pv?: number; uv?: number }
type VisitHit = { ip?: string; path?: string; referrer?: string; t?: string; ua?: string }

function visitDays(v: Visits): VisitDay[] {
  return ((v.days as any) || []).slice(0, 7).reverse()
}

function visitRecent(v: Visits): VisitHit[] {
  return (v.recent as any) || []
}

function visitDomain(v: Visits | null): string {
  const url = (v && typeof v.url === 'string' && v.url) || ''
  return url.replace(/^https?:\/\//, '')
}

function VisitsBody({ data, state }: { data: Visits | null; state: VisitsState }) {
  if (state === 'loading') return <div className="visits-empty">加载中…</div>
  if (state === 'error' || !data) {
    return <div className="visits-empty">拉取失败（网络或服务异常），点右上角「刷新」重试</div>
  }
  if (data.online === false) {
    return (
      <>
        <div className="visits-offline" title={data.error || ''}>
          <span className="visits-offline-dot" /> 断线：{visitDomain(data) || '线上站点'} 不可访问
        </div>
        {data.error && <div className="visits-offline-reason">{data.error}</div>}
      </>
    )
  }

  const days = visitDays(data)
  const recent = visitRecent(data)
  return (
    <>
      <div className="visits-grid">
        <span className="visits-num">
          <b>{fmtNumber(data.total as number)}</b>总访问
        </span>
        <span className="visits-num">
          <b>{fmtNumber(data.today as number)}</b>今日
        </span>
        <span className="visits-num">
          <b>{fmtNumber(data.uv as number)}</b>独立访客
        </span>
      </div>
      {days.length > 0 && (
        <div className="visits-days">
          {days.map((d) => (
            <span className="visits-day" key={d.d} title={`${d.d} PV ${d.pv} UV ${d.uv}`}>
              {d.d ? d.d.slice(5) : ''}·{d.pv}
            </span>
          ))}
        </div>
      )}
      {recent.length > 0 && (
        <div className="visits-recent">
          <div className="visits-recent-head">最近访客（仅本机可见）</div>
          <ul>
            {recent.map((r, i) => (
              <li key={i} title={r.ua || ''}>
                <span className="visits-ip">{r.ip || '—'}</span>
                <span className="visits-path">{r.path || ''}</span>
                {r.referrer && <span className="visits-ref">{r.referrer}</span>}
                <span className="visits-time">{r.t ? r.t.slice(11, 16) : ''}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  )
}

type VisitEntry = { project: Project; data: Visits | null; state: VisitsState }

export function VisitsPage({ role }: { role: string }) {
  const [entries, setEntries] = useState<VisitEntry[]>([])
  const [allCount, setAllCount] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setError('')
    try {
      const page = await API.listProjects(undefined, role)
      const all = page.projects || []
      setAllCount(all.length)
      // 只拉已配置的站点：未配置的（大多数）不必发 9 个代理请求，既省一轮
      // 8s 超时，也不会把按 IP 的限流额度耗光。
      const projects = all.filter((p) => p.visits_configured)
      const rows = await Promise.all(
        projects.map(async (p): Promise<VisitEntry> => {
          // 并发拉 9 个站点时会撞上每秒 20 次的 IP 限流（429 是瞬时的），
          // 失败重试一次再判死，避免把正常站点误报成「拉取失败」。
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              const v = await API.projectVisits(p.id, role)
              const state: VisitsState = !v || !v.configured ? 'unconfigured' : v.online === false ? 'offline' : 'online'
              return { project: p, data: v, state }
            } catch {
              if (attempt === 0) await new Promise((r) => setTimeout(r, 500))
            }
          }
          return { project: p, data: null, state: 'error' }
        }),
      )
      setEntries(rows)
    } catch (e: any) {
      setError(e.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [role])

  // project-visits 是 human_admin 资源；拿别的角色去拉只会 403，
  // 前端再把它当成「未配置」就什么都看不到，所以先按角色短路。
  const allowed = role === 'human_admin'

  useEffect(() => {
    if (!allowed) {
      setEntries([])
      setLoading(false)
      return
    }
    load()
    // 访客数据变化慢，60s 一次足够；项目数量有限（每站一次代理请求）。
    const t = window.setInterval(() => { if (!document.hidden) load() }, 60000)
    return () => window.clearInterval(t)
  }, [load, allowed])

  if (!allowed) {
    return (
      <div className="page">
        <div className="page-head">
          <div>
            <h1>访客统计</h1>
            <p className="muted">需要「终审」角色才能读取各站点访客数据（project-visits 资源）。</p>
          </div>
        </div>
        <div className="panel"><div className="empty">在顶栏把角色切到「终审」后自动加载。</div></div>
      </div>
    )
  }

  if (loading && entries.length === 0) return <Spinner label="正在读取各站点访客数据…" />
  if (error && entries.length === 0) return <ErrorBox error={error} onRetry={load} />

  const shown = entries
  const online = entries.filter((e) => e.state === 'online')
  const sum = (key: string) =>
    online.reduce((acc, e) => acc + Number((e.data as any)?.[key] || 0), 0)
  const skipped = Math.max(0, allCount - shown.length)

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>访客统计</h1>
          <p className="muted">
            数据来自各站点自己的访客接口（只读凭据）；控制面只代理，不落库。
          </p>
        </div>
        <button className="btn" onClick={load} disabled={loading}>
          {loading ? '刷新中…' : '刷新'}
        </button>
      </div>

      <div className="stats">
        <StatCard label="接入站点" value={fmtNumber(shown.length)} />
        <StatCard label="总访问" value={fmtNumber(sum('total'))} />
        <StatCard label="今日" value={fmtNumber(sum('today'))} />
        <StatCard label="独立访客合计" value={fmtNumber(sum('uv'))} />
      </div>

      {shown.length === 0 ? (
        <div className="panel">
          <div className="empty">
            还没有项目配置访客统计：在目标的 note 里写「公网域名 你的域名」，并在部署参数里带
            <code> &lt;APP&gt;_VISIT_PIN=…</code>。
          </div>
        </div>
      ) : (
        <div className="visits-cards">
          {shown.map((e) => (
            <article className="card visits-card" key={e.project.id}>
              <header className="visits-card-head">
                <div>
                  <h2>{e.project.name}</h2>
                  <div className="muted small mono">{visitDomain(e.data) || '—'}</div>
                </div>
                <span className={e.state === 'online' ? 'chip' : 'chip warn'}>
                  {e.state === 'online' ? '在线' : e.state === 'offline' ? '断线' : '拉取失败'}
                </span>
              </header>
              <VisitsBody data={e.data} state={e.state} />
            </article>
          ))}
        </div>
      )}

      {skipped > 0 && (
        <p className="muted small">
          另有 {skipped} 个项目未配置访客统计（目标 note 里没有「公网域名」或部署参数里没有
          <code> &lt;APP&gt;_VISIT_PIN</code>），不在此页显示。
        </p>
      )}
    </div>
  )
}
