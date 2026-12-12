import { useCallback, useEffect, useRef, useState } from 'react'
import { Events } from '@wailsio/runtime'
import {
  CancelCompress,
  CheckTools,
  PickInputFile,
  PickOutputFile,
  Probe,
  StartCompress,
} from '../bindings/changeme/compressservice'
import type {
  CompressOptions,
  CompressProgress,
  CompressResult,
  CompressError,
  CompressCancelled,
  FilesDroppedEvent,
  MediaInfo,
} from '../bindings/changeme/models'
import {
  AppFilesDropped,
  CompressCancelled as CancelledEvent,
  CompressDone,
  CompressError as ErrorEvent,
  CompressProgress as ProgressEvent,
} from '../bindings/events'

const CRF_PRESETS = [
  { value: 20, label: '高质量', sub: '接近原画' },
  { value: 24, label: '均衡', sub: '推荐' },
  { value: 28, label: '高压缩', sub: '省空间' },
]

const PRESETS = ['ultrafast', 'veryfast', 'fast', 'medium', 'slow', 'slower']

type Phase = 'idle' | 'compressing' | 'done' | 'error' | 'cancelled'

function formatBytes(n: number): string {
  if (!n || n < 0) return '—'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function formatDuration(sec: number): string {
  if (!sec || !isFinite(sec)) return '—'
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = Math.floor(sec % 60)
  return h > 0 ? `${h}小时${String(m).padStart(2, '0')}分` : `${m}分${String(s).padStart(2, '0')}秒`
}

function App() {
  const [tools, setTools] = useState<string | null>(null)
  const [toolsErr, setToolsErr] = useState('')
  const [media, setMedia] = useState<MediaInfo | null>(null)
  const [crf, setCrf] = useState(24)
  const [preset, setPreset] = useState('medium')
  const [audioMode, setAudioMode] = useState('copy')
  const [hardware, setHardware] = useState(false)
  const [mode, setMode] = useState<'quality' | 'target'>('quality')
  const [targetGB, setTargetGB] = useState('2.5')
  const [phase, setPhase] = useState<Phase>('idle')
  const [progress, setProgress] = useState<CompressProgress | null>(null)
  const [result, setResult] = useState<CompressResult | null>(null)
  const [errorMsg, setErrorMsg] = useState('')
  const [dragging, setDragging] = useState(false)
  const taskIdRef = useRef<string | null>(null)

  useEffect(() => {
    CheckTools().then(setTools).catch((e) => setToolsErr(String(e?.message || e)))

    const offProgress = Events.On(ProgressEvent, (ev) => {
      const p = ev.data as CompressProgress
      if (!taskIdRef.current || p.taskId === taskIdRef.current) setProgress(p)
    })
    const offDone = Events.On(CompressDone, (ev) => {
      const r = ev.data as CompressResult
      if (taskIdRef.current && r.taskId !== taskIdRef.current) return
      setResult(r); setProgress(null); taskIdRef.current = null; setPhase('done')
    })
    const offError = Events.On(ErrorEvent, (ev) => {
      const e = ev.data as CompressError
      if (taskIdRef.current && e.taskId !== taskIdRef.current) return
      setErrorMsg(e.message); setProgress(null); taskIdRef.current = null; setPhase('error')
    })
    const offCancel = Events.On(CancelledEvent, (ev) => {
      const c = ev.data as CompressCancelled
      if (taskIdRef.current && c.taskId !== taskIdRef.current) return
      setProgress(null); taskIdRef.current = null; setPhase('cancelled')
    })
    return () => { offProgress(); offDone(); offError(); offCancel() }
  }, [])

  const loadFile = useCallback(async (path: string) => {
    if (!path) return
    try {
      const info = await Probe(path)
      setMedia(info)
      setPhase('idle'); setResult(null); setErrorMsg(''); setProgress(null)
    } catch (e) {
      setErrorMsg(String((e as Error)?.message || e))
      setPhase('error')
    }
  }, [])

  // 原生文件拖放：Wails 从 OS 层拿到真实路径，规避 DataTransfer.path 非标准属性。
  useEffect(() => {
    const off = Events.On(AppFilesDropped, (ev) => {
      const d = ev.data as FilesDroppedEvent
      if (d?.path) void loadFile(d.path)
    })
    return () => { off() }
  }, [loadFile])

  const handlePick = useCallback(async () => {
    try {
      const path = await PickInputFile()
      if (path) await loadFile(path)
    } catch (e) {
      setErrorMsg(String((e as Error)?.message || e)); setPhase('error')
    }
  }, [loadFile])

  const handleDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault()
    setDragging(false)
    const file = e.dataTransfer.files?.[0]
    if (!file) return
    const path = (file as File & { path?: string }).path
    if (path) await loadFile(path)
  }, [loadFile])

  const handleStart = useCallback(async () => {
    if (!media) return
    setErrorMsg(''); setResult(null); setProgress(null); setPhase('compressing')
    try {
      let outputPath = ''
      if (mode === 'target') {
        const name = media.name.replace(/\.[^.]+$/, '') + '_h265.mp4'
        outputPath = await PickOutputFile(name)
        if (!outputPath) { setPhase('idle'); return }
      }
      const opts: CompressOptions = {
        inputPath: media.path,
        outputPath,
        crf,
        preset,
        audioMode,
        hardware,
        targetSizeMB: mode === 'target' ? Number(targetGB) * 1024 : 0,
      }
      const id = await StartCompress(opts)
      taskIdRef.current = id
    } catch (e) {
      setErrorMsg(String((e as Error)?.message || e)); setPhase('error')
    }
  }, [media, mode, crf, preset, audioMode, hardware, targetGB])

  const handleCancel = useCallback(async () => {
    if (!taskIdRef.current) return
    try { await CancelCompress(taskIdRef.current) } catch { /* 任务可能已结束 */ }
  }, [])

  const isBusy = phase === 'compressing'
  const targetMbps = media && Number(targetGB) > 0
    ? (Number(targetGB) * 8 * 1024 * 0.98) / Math.max(media.durationSec, 1)
    : 0

  return (
    <div className="app" data-file-drop-target>
      <header className="topbar">
        <div className="brand-mark">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M12 3v12M12 15l-4-4M12 15l4-4" strokeLinecap="round" strokeLinejoin="round" />
            <rect x="3" y="17" width="18" height="3" rx="1" />
          </svg>
        </div>
        <h1>视频压缩</h1>
        <span className="subtitle">H.265 / HEVC · 本地处理，不上传</span>
        <div className="tool-status">
          <span className={`dot ${toolsErr ? 'err' : tools ? 'ok' : ''}`} />
          {toolsErr ? 'FFmpeg 不可用' : tools ? `FFmpeg ${tools}` : '检测中…'}
        </div>
      </header>

      <main className="main">
        <div className="wrap">
          {!media ? (
            <div
              className={`dropzone ${dragging ? 'dragging' : ''}`}
              onClick={handlePick}
              onDragOver={(e) => { e.preventDefault(); setDragging(true) }}
              onDragLeave={() => setDragging(false)}
              onDrop={handleDrop}
            >
              <div className="drop-icon">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                  <path d="M12 16V4M12 4L7 9M12 4l5 5" strokeLinecap="round" strokeLinejoin="round" />
                  <path d="M4 15v3a2 2 0 002 2h12a2 2 0 002-2v-3" strokeLinecap="round" />
                </svg>
              </div>
              <h2>选择要压缩的视频</h2>
              <p>拖拽文件到窗口任意位置，或 <span className="link">点击选择</span></p>
            </div>
          ) : (
            <div className="filecard">
              <div className="finfo">
                <p className="filename">{media.name}</p>
                <p className="filepath">{media.path}</p>
                <div className="specs">
                  <span className="spec">分辨率<b>{media.width}×{media.height}</b></span>
                  <span className="spec">时长<b>{formatDuration(media.durationSec)}</b></span>
                  <span className="spec">大小<b>{formatBytes(media.sizeBytes)}</b></span>
                  {media.bitrateKbps > 0 && <span className="spec">码率<b>{media.bitrateKbps.toFixed(1)} Mbps</b></span>}
                  {media.videoCodec && <span className="spec">编码<b>{media.videoCodec.toUpperCase()}</b></span>}
                  {media.fps > 0 && <span className="spec">帧率<b>{media.fps.toFixed(0)} fps</b></span>}
                </div>
              </div>
              <button className="btn-change" onClick={handlePick} disabled={isBusy}>更换</button>
            </div>
          )}

          {media && (
            <>
              <section className="section">
                <h3 className="section-title"><span className="num">1</span>压缩方式</h3>
                <div className="seg">
                  <button className={mode === 'quality' ? 'active' : ''} onClick={() => setMode('quality')} disabled={isBusy}>
                    按质量<span className="seg-sub">推荐，自动分配码率</span>
                  </button>
                  <button className={mode === 'target' ? 'active' : ''} onClick={() => setMode('target')} disabled={isBusy}>
                    按目标体积<span className="seg-sub">两遍编码，锁定大小</span>
                  </button>
                </div>
              </section>

              <section className="section">
                <h3 className="section-title"><span className="num">2</span>编码参数</h3>

                {mode === 'quality' ? (
                  <div className="field">
                    <div className="field-label">
                      <span>画质档位 (CRF)</span>
                      <span className="hint">越小越清晰，体积越大</span>
                    </div>
                    <div className="seg">
                      {CRF_PRESETS.map((p) => (
                        <button key={p.value} className={crf === p.value ? 'active' : ''} onClick={() => setCrf(p.value)} disabled={isBusy}>
                          {p.label}<span className="seg-sub">{p.sub} · CRF {p.value}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="field">
                    <div className="field-label">
                      <span>目标文件大小</span>
                      <span className="hint">两遍编码，可能不够精确</span>
                    </div>
                    <div className="target-box">
                      <input type="number" min="0.1" max="100" step="0.1" value={targetGB}
                        onChange={(e) => setTargetGB(e.target.value)} disabled={isBusy} />
                      <span className="unit">GB</span>
                    </div>
                    <div className="target-estimate">
                      目标视频码率约 <b>{targetMbps.toFixed(1)} Mbps</b>（已预留音轨与容器开销）
                    </div>
                  </div>
                )}

                <div className="field row">
                  <div>
                    <div className="field-label"><span>编码速度</span></div>
                    <select value={preset} onChange={(e) => setPreset(e.target.value)} disabled={isBusy || hardware}>
                      {PRESETS.map((p) => <option key={p} value={p}>{p}</option>)}
                    </select>
                  </div>
                  <div>
                    <div className="field-label"><span>音轨</span></div>
                    <select value={audioMode} onChange={(e) => setAudioMode(e.target.value)} disabled={isBusy}>
                      <option value="copy">原样保留</option>
                      <option value="aac">转 AAC 128k</option>
                      <option value="none">移除音轨</option>
                    </select>
                  </div>
                </div>

                <div className="field">
                  <div className="toggle-row">
                    <div className="label">
                      硬件加速（VideoToolbox）
                      <small>更快但体积略大；开启后不支持两遍编码</small>
                    </div>
                    <label className="switch">
                      <input type="checkbox" checked={hardware}
                        onChange={(e) => setHardware(e.target.checked)} disabled={isBusy || mode === 'target'} />
                      <span className="slider" />
                    </label>
                  </div>
                </div>
              </section>

              <div className="actionbar">
                {isBusy ? (
                  <button className="btn-ghost" onClick={handleCancel}>取消</button>
                ) : (
                  <button className="btn-primary" onClick={handleStart} disabled={!tools || !media}>
                    <svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z" /></svg>
                    开始压缩
                  </button>
                )}
                <span className="note">
                  {mode === 'quality' ? '输出为 MP4，原音轨默认保留' : '将弹出窗口选择输出位置'}
                </span>
              </div>

              {isBusy && progress && (
                <div className="progress-card">
                  <div className="progress-head">
                    <span className="stage">{progress.stage}{progress.pass > 0 && ` · 第 ${progress.pass} 遍`}</span>
                    <span className="pct">{progress.percent.toFixed(1)}%</span>
                  </div>
                  <div className="progress-track">
                    <div className="progress-fill" style={{ width: `${progress.percent}%` }} />
                  </div>
                  <div className="progress-meta">
                    <span>速度 <b>{progress.speed || '—'}</b></span>
                    <span>已用时 <b>{formatDuration(progress.elapsedSec)}</b></span>
                    <span>预计剩余 <b>{formatDuration(progress.remainingSec)}</b></span>
                    {progress.bitrate && <span>码率 <b>{progress.bitrate}</b></span>}
                  </div>
                </div>
              )}

              {phase === 'done' && result && (
                <div className="result-card">
                  <div className="result-title ok">
                    压缩完成<span className="saved-badge">节省 {((1 - result.ratio) * 100).toFixed(0)}%</span>
                  </div>
                  <div className="result-stats">
                    <div className="stat"><div className="k">原文件</div><div className="v">{formatBytes(result.inputBytes)}</div></div>
                    <div className="stat"><div className="k">压缩后</div><div className="v">{formatBytes(result.outputBytes)}</div></div>
                    <div className="stat"><div className="k">耗时</div><div className="v">{formatDuration(result.durationSec)}</div></div>
                  </div>
                  <div className="target-estimate" style={{ marginTop: 12 }}>输出：{result.outputPath}</div>
                </div>
              )}

              {(phase === 'error' || phase === 'cancelled') && (
                <div className={`result-card ${phase === 'error' ? 'error' : ''}`}>
                  <div className={phase === 'error' ? 'result-title err' : 'result-title'}>
                    {phase === 'error' ? '压缩失败' : '已取消'}
                  </div>
                  {errorMsg && <div style={{ fontSize: 12, whiteSpace: 'pre-wrap' }}>{errorMsg}</div>}
                </div>
              )}
            </>
          )}
        </div>
      </main>

      <footer className="footer">
        <span>H.265 / HEVC · CRF 恒定质量 · 两遍编码可选</span>
        <span>文件全程在本机处理</span>
      </footer>
    </div>
  )
}

export default App
