import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentResult, AccessEvent, Deployment, Diagnosis, EnvironmentAction, EnvironmentGroup, FsEntry, Health, KBEntry, LLMConfig, Meta, Overview, Project, Release, ReleasePlan, ReleaseStage, Run, RunLog, ScanCandidate, StageResult, Visits } from '../api'
import { API, Badge, Spinner, ErrorBox, StatCard, ROLE_LABEL, METHOD_LABEL, PROBE_LABEL, targetEnv, envLabel, deployOptions, deployPortFor, targetNeedsPort, releaseStatusLabel, releaseStageShort, fmtTime, fmtNumber, statusClass } from '../shared'

// ---------- 发布确认 ----------

// 发布/流水线共用：先选目标，再确认端口。
// 腾讯云测试目标默认 8080（现有 8081/8082 保留）；阿里云生产目标不读配置端口，必须手填。
export function DeployModal({
  project,
  action,
  role,
  onClose,
  onDone,
}: {
  project: Project
  action: 'deploy' | 'pipeline'
  role: string
  onClose: () => void
  onDone: (runId: string, label: string) => void
}) {
  const options = useMemo(() => deployOptions(project), [project])
  const initial = options.find((o) => o.name === (project.primary_target || '')) || options[0]
  const [targetName, setTargetName] = useState(initial?.name || '')
  const [port, setPort] = useState(deployPortFor(initial))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const selected = options.find((o) => o.name === targetName) || initial
  const portRelevant = selected ? targetNeedsPort(selected) : false
  const portInvalid =
    portRelevant && port.trim() !== '' && (!/^\d+$/.test(port.trim()) || Number(port) < 1 || Number(port) > 65535)
  const needPort = portRelevant && selected.env === 'prod' && port.trim() === ''
  const disabled = busy || !selected || needPort || portInvalid

  const pickTarget = (name: string) => {
    const next = options.find((o) => o.name === name)
    setTargetName(name)
    setPort(next ? deployPortFor(next) : '')
    setError('')
  }

  const submit = async () => {
    if (disabled || !selected) return
    setBusy(true)
    setError('')
    const body = { target: selected.name, port: port.trim(), confirm_prod: selected.env === 'prod' }
    try {
      const res: any =
        action === 'deploy'
          ? await API.deploy(project.id, role, body)
          : await API.action(project.id, 'pipeline', role, body)
      const run = res && (res.run || res)
      const runId = run && typeof run === 'object' ? run.id : res?.run_id || ''
      onDone(runId, action === 'deploy' ? '发布' : '流水线')
    } catch (e: any) {
      setError(e.message || String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>{action === 'deploy' ? '发布' : '流水线'}「{project.name}」</h3>
          <button className="btn ghost" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="modal-body">
          <p className="muted small" style={{ margin: 0 }}>
            测试目标默认使用 8080，可改；生产目标不保存端口，每次发布必须指定。
          </p>

          <label className="fld">
            <span>发布目标</span>
            <select className="input" value={targetName} onChange={(e) => pickTarget(e.target.value)}>
              {options.map((o) => (
                <option key={o.name || '__default'} value={o.name}>
                  {o.name || '默认发布目标'} · {o.envLabel}
                  {o.spec?.method ? ` · ${METHOD_LABEL[o.spec?.method || ''] || o.spec.method}` : ''}
                </option>
              ))}
            </select>
          </label>

          {selected && (
            <div className="deploy-target">
              <span className={selected.env === 'prod' ? 'env-pill prod' : selected.env === 'test' ? 'env-pill test' : 'env-pill'}>
                {selected.envLabel}
              </span>
              <span className="muted small">
                {selected.name || '默认发布目标'}
                {selected.spec?.ssh_host ? ` · ${selected.spec.ssh_host}` : ''}
                {selected.spec?.ssh_container_port ? ` · 容器端口 ${selected.spec.ssh_container_port}` : ''}
              </span>
            </div>
          )}

          {portRelevant ? (
            <label className="fld">
              <span>
                宿主端口
                {selected.env === 'prod'
                  ? '（生产必填）'
                  : selected.env === 'test'
                    ? '（默认 8080）'
                    : ''}
              </span>
              <input
                className="input"
                inputMode="numeric"
                placeholder={selected.env === 'prod' ? '例如 8095' : '8080'}
                value={port}
                onChange={(e) => setPort(e.target.value)}
              />
            </label>
          ) : (
            <div className="notice ok">该目标是 {METHOD_LABEL[selected.spec?.method || ''] || selected.spec?.method} 部署，不需要宿主端口。</div>
          )}

          {needPort && <div className="notice err">生产环境必须填写端口，配置里的旧端口不会作为默认值。</div>}
          {portInvalid && <div className="notice err">端口必须是 1-65535 的数字。</div>}
          {error && <div className="notice err">{error}</div>}
        </div>
        <div className="modal-foot">
          <button className="btn ghost" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button className="btn primary" onClick={submit} disabled={disabled}>
            {busy ? '提交中…' : action === 'deploy' ? '确认发布' : '执行流水线'}
          </button>
        </div>
      </div>
    </div>
  )
}
