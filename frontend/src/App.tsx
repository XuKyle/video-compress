import { useCallback, useEffect, useRef, useState } from 'react'
import { Events } from '@wailsio/runtime'
import {
  CancelCompress,
  CheckEncoders,
  CheckTools,
  PickInputFiles,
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

const QUALITY_TIERS = [
  { label: '高质量', sub: '接近原画' },
  { label: '均衡', sub: '推荐' },
  { label: '高压缩', sub: '省空间' },
]
const CRF_H265 = [20, 24, 28]
const CRF_AV1 = [30, 34, 38]
const PRESETS_H265 = ['ultrafast', 'veryfast', 'fast', 'medium', 'slow', 'slower']
const PRESETS_AV1 = [
  { value: '12', label: '极快' }, { value: '10', label: '快' },
  { value: '8', label: '较快' }, { value: '6', label: '均衡' },
  { value: '4', label: '慢' }, { value: '2', label: '极慢' },
]

type Codec = 'h265' | 'av1'
type Mode = 'quality' | 'target'
type ItemStatus = 'queued' | 'compressing' | 'done' | 'error' | 'cancelled'

interface QueueItem {
  key: string
  media: MediaInfo
  status: ItemStatus
  taskId?: string
  progress?: CompressProgress
  result?: CompressResult
  errorMsg?: string
}

interface Params {
  codec: Codec
  quality: number
  presetIdx: number
  audioMode: string
  hardware: boolean
  mode: Mode
  targetGB: string
  concurrency: number
}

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

const STATUS_LABEL: Record<ItemStatus, string> = {
  queued: '排队中', compressing: '压缩中', done: '完成', error: '失败', cancelled: '已取消',
}

function App() {
  const [tools, setTools] = useState<string | null>(null)
  const [toolsErr, setToolsErr] = useState('')
  const [encoders, setEncoders] = useState<string[]>([])
  const [items, setItemsState] = useState<QueueItem[]>([])
  const [codec, setCodec] = useState<Codec>('h265')
  const [quality, setQuality] = useState(1)
  const [presetIdx, setPresetIdx] = useState(3)
  const [audioMode, setAudioMode] = useState('copy')
  const [hardware, setHardware] = useState(false)
  const [mode, setMode] = useState<Mode>('quality')
  const [targetGB, setTargetGB] = useState('2.5')
  const [concurrency, setConcurrency] = useState(2)
  const [dragging, setDragging] = useState(false)
  const [globalError, setGlobalError] = useState('')

  const itemsRef = useRef<QueueItem[]>([])
  const seqRef = useRef(0)
  const eventBufferRef = useRef<Map<string, Array<(key: string) => void>>>(new Map())
  const paramsRef = useRef<Params>({ codec, quality, presetIdx, audioMode, hardware, mode, targetGB, concurrency })
  paramsRef.current = { codec, quality, presetIdx, audioMode, hardware, mode, targetGB, concurrency }

  const setItems = useCallback((updater: (prev: QueueItem[]) => QueueItem[]) => {
    const next = updater(itemsRef.current)
    itemsRef.current = next
    setItemsState(next)
  }, [])

  const routeEvent = useCallback((taskId: string, fn: (key: string) => void) => {
    const item = itemsRef.current.find((i) => i.taskId === taskId)
    if (item) {
      fn(item.key)
    } else {
      const list = eventBufferRef.current.get(taskId) || []
      list.push(fn)
      eventBufferRef.current.set(taskId, list)
    }
  }, [])

  const startTask = useCallback(async (item: QueueItem) => {
    const p = paramsRef.current
    setItems((prev) => prev.map((i) => i.key === item.key
      ? { ...i, status: 'compressing', progress: undefined, result: undefined, errorMsg: undefined, taskId: undefined }
      : i))
    try {
      const opts: CompressOptions = {
        inputPath: item.media.path,
        outputPath: '',
        codec: p.codec,
        crf: p.codec === 'av1' ? CRF_AV1[p.quality] : CRF_H265[p.quality],
        preset: p.codec === 'av1' ? PRESETS_AV1[p.presetIdx].value : PRESETS_H265[p.presetIdx],
        audioMode: p.audioMode,
        hardware: p.codec === 'h265' && p.hardware,
        targetSizeMB: p.mode === 'target' ? Number(p.targetGB) * 1024 : 0,
      }
      const taskId = await StartCompress(opts)
      setItems((prev) => prev.map((i) => i.key === item.key ? { ...i, taskId } : i))
      const buffered = eventBufferRef.current.get(taskId) || []
      eventBufferRef.current.delete(taskId)
      buffered.forEach((fn) => fn(item.key))
    } catch (e) {
      setItems((prev) => prev.map((i) => i.key === item.key
        ? { ...i, status: 'error', errorMsg: String((e as Error)?.message || e) }
        : i))
    }
  }, [setItems])

  const pump = useCallback(() => {
    const running = itemsRef.current.filter((i) => i.status === 'compressing').length
    const slots = Math.max(0, paramsRef.current.concurrency - running)
    if (slots === 0) return
    const queued = itemsRef.current.filter((i) => i.status === 'queued').slice(0, slots)
    queued.forEach((item) => { void startTask(item) })
  }, [startTask])

  const pumpRef = useRef(pump)
  pumpRef.current = pump

  useEffect(() => {
    CheckTools().then(setTools).catch((e) => setToolsErr(String(e?.message || e)))
    CheckEncoders().then((list) => setEncoders(list || [])).catch(() => setEncoders([]))

    const offProgress = Events.On(ProgressEvent, (ev) => {
      const p = ev.data as CompressProgress
      routeEvent(p.taskId, (key) => setItems((prev) => prev.map((i) => i.key === key ? { ...i, progress: p } : i)))
    })
    const offDone = Events.On(CompressDone, (ev) => {
      const r = ev.data as CompressResult
      routeEvent(r.taskId, (key) => {
        setItems((prev) => prev.map((i) => i.key === key
          ? { ...i, status: 'done', result: r, progress: undefined, taskId: undefined }
          : i))
        setTimeout(() => pumpRef.current(), 0)
      })
    })
    const offError = Events.On(ErrorEvent, (ev) => {
      const e = ev.data as CompressError
      routeEvent(e.taskId, (key) => {
        setItems((prev) => prev.map((i) => i.key === key
          ? { ...i, status: 'error', errorMsg: e.message, progress: undefined, taskId: undefined }
          : i))
        setTimeout(() => pumpRef.current(), 0)
      })
    })
    const offCancel = Events.On(CancelledEvent, (ev) => {
      const c = ev.data as CompressCancelled
      routeEvent(c.taskId, (key) => {
        setItems((prev) => prev.map((i) => i.key === key
          ? { ...i, status: 'cancelled', progress: undefined, taskId: undefined }
          : i))
        setTimeout(() => pumpRef.current(), 0)
      })
    })
    return () => { offProgress(); offDone(); offError(); offCancel() }
  }, [routeEvent, setItems])

  const addPaths = useCallback(async (paths: string[]) => {
    const unique = paths.filter((p) => p && !itemsRef.current.some((i) => i.media.path === p))
    if (unique.length === 0) return
    setGlobalError('')
    const results = await Promise.allSettled(unique.map((p) => Probe(p)))
    const added: QueueItem[] = []
    results.forEach((r, idx) => {
      if (r.status === 'fulfilled') {
        added.push({ key: `item-${++seqRef.current}`, media: r.value, status: 'queued' })
      } else {
        setGlobalError(`无法读取 ${unique[idx]}: ${String((r.reason as Error)?.message || r.reason)}`)
      }
    })
    if (added.length) setItems((prev) => [...prev, ...added])
  }, [setItems])

  useEffect(() => {
    const off = Events.On(AppFilesDropped, (ev) => {
      const d = ev.data as FilesDroppedEvent
      if (d?.paths?.length) void addPaths(d.paths)
    })
    return () => { off() }
  }, [addPaths])

  const handlePick = useCallback(async () => {
    try {
      const paths = await PickInputFiles()
      if (paths?.length) await addPaths(paths)
    } catch (e) {
      setGlobalError(String((e as Error)?.message || e))
    }
  }, [addPaths])

  const handleDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault()
    setDragging(false)
    const files = Array.from(e.dataTransfer.files || [])
    const paths = files.map((f) => (f as File & { path?: string }).path).filter((p): p is string => !!p)
    if (paths.length) await addPaths(paths)
  }, [addPaths])

  const handleStart = useCallback(() => {
    setGlobalError('')
    setItems((prev) => prev.map((i) => (i.status === 'queued' || i.status === 'error' || i.status === 'cancelled')
      ? { ...i, status: 'queued', errorMsg: undefined, result: undefined }
      : i))
    setTimeout(() => pumpRef.current(), 0)
  }, [setItems])

  const handleCancelAll = useCallback(async () => {
    const ids = itemsRef.current.map((i) => i.taskId).filter((id): id is string => !!id)
    await Promise.all(ids.map((id) => CancelCompress(id).catch(() => undefined)))
  }, [])

  const handleRemove = useCallback((item: QueueItem) => {
    if (item.status === 'compressing') return
    setItems((prev) => prev.filter((i) => i.key !== item.key))
  }, [setItems])

  const handleClearFinished = useCallback(() => {
    setItems((prev) => prev.filter((i) => i.status === 'queued' || i.status === 'compressing'))
  }, [setItems])

  const busy = items.some((i) => i.status === 'compressing')
  const queuedCount = items.filter((i) => i.status === 'queued').length
  const doneCount = items.filter((i) => i.status === 'done').length
  const encAv1 = encoders.includes('av1')
  const encH265 = encoders.includes('h265')
  const canStart = queuedCount > 0 && !!tools && encoders.length > 0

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
        <span className="subtitle">H.265 / AV1 · 本地处理，不上传</span>
        <div className="tool-status">
          <span className={`dot ${toolsErr ? 'err' : tools ? 'ok' : ''}`} />
          {toolsErr ? 'FFmpeg 不可用' : tools ? `FFmpeg ${tools}` : '检测中…'}
        </div>
      </header>

      <main className="main">
        <div className="wrap">
          {globalError && <div className="global-error">{globalError}</div>}

          {items.length === 0 ? (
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
              <p>支持多选 · 拖拽文件到窗口任意位置，或 <span className="link">点击选择</span></p>
            </div>
          ) : (
            <>
              <section className="section file-section">
                <div className="section-head">
                  <h3 className="section-title">文件队列 <span className="count">{items.length}</span></h3>
                  <div className="head-actions">
                    <button className="btn-mini" onClick={handlePick} disabled={busy}>+ 添加</button>
                    <button className="btn-mini" onClick={handleClearFinished} disabled={busy}>清除已完成</button>
                  </div>
                </div>
                <div className="queue">
                  {items.map((item) => (
                    <div key={item.key} className={`qitem ${item.status}`}>
                      <div className="qtop">
                        <div className="qname" title={item.media.path}>{item.media.name}</div>
                        <span className={`badge ${item.status}`}>{STATUS_LABEL[item.status]}</span>
                        <button className="qremove" onClick={() => handleRemove(item)} disabled={item.status === 'compressing'}>×</button>
                      </div>
                      <div className="qspecs">
                        <span>{item.media.width}×{item.media.height}</span>
                        <span>{formatDuration(item.media.durationSec)}</span>
                        <span>{formatBytes(item.media.sizeBytes)}</span>
                        {item.media.bitrateKbps > 0 && <span>{item.media.bitrateKbps.toFixed(1)} Mbps</span>}
                        {item.media.videoCodec && <span>{item.media.videoCodec.toUpperCase()}</span>}
                      </div>
                      {item.status === 'compressing' && item.progress && (
                        <div className="qprogress">
                          <div className="qtrack"><div className="qfill" style={{ width: `${item.progress.percent}%` }} /></div>
                          <div className="qmeta">
                            <span>{item.progress.percent.toFixed(1)}%</span>
                            <span>{item.progress.speed || '—'}</span>
                            <span>剩余 {formatDuration(item.progress.remainingSec)}</span>
                          </div>
                        </div>
                      )}
                      {item.status === 'done' && item.result && (
                        <div className="qresult">
                          输出 {formatBytes(item.result.outputBytes)} · 节省 {((1 - item.result.ratio) * 100).toFixed(0)}% · 耗时 {formatDuration(item.result.durationSec)}
                        </div>
                      )}
                      {(item.status === 'error' || item.status === 'cancelled') && (
                        <div className="qresult err">{item.status === 'cancelled' ? '已取消' : (item.errorMsg || '压缩失败')}</div>
                      )}
                    </div>
                  ))}
                </div>
              </section>

              <section className="section">
                <h3 className="section-title"><span className="num">1</span>编码格式</h3>
                <div className="seg">
                  <button className={codec === 'h265' ? 'active' : ''} onClick={() => { setCodec('h265'); setHardware(false) }} disabled={busy || !encH265}>
                    H.265 / HEVC<span className="seg-sub">兼容性最佳 · 默认</span>
                  </button>
                  <button className={codec === 'av1' ? 'active' : ''} onClick={() => setCodec('av1')} disabled={busy || !encAv1}>
                    AV1<span className="seg-sub">同画质省约 15–20% · 较慢</span>
                  </button>
                </div>
                {!encAv1 && <div className="hint-line">本机 ffmpeg 未编译 AV1 编码器，H.265 不受影响</div>}
              </section>

              <section className="section">
                <h3 className="section-title"><span className="num">2</span>压缩方式</h3>
                <div className="seg">
                  <button className={mode === 'quality' ? 'active' : ''} onClick={() => setMode('quality')} disabled={busy}>
                    按质量<span className="seg-sub">推荐，自动分配码率</span>
                  </button>
                  <button className={mode === 'target' ? 'active' : ''} onClick={() => setMode('target')} disabled={busy}>
                    按目标体积<span className="seg-sub">两遍编码，每文件单独计算</span>
                  </button>
                </div>
              </section>

              <section className="section">
                <h3 className="section-title"><span className="num">3</span>编码参数</h3>
                {mode === 'quality' ? (
                  <div className="field">
                    <div className="field-label">
                      <span>画质档位</span>
                      <span className="hint">{codec === 'av1' ? `AV1 CRF ${CRF_AV1[quality]}` : `x265 CRF ${CRF_H265[quality]}`} · 越小越清晰</span>
                    </div>
                    <div className="seg">
                      {QUALITY_TIERS.map((t, idx) => (
                        <button key={t.label} className={quality === idx ? 'active' : ''} onClick={() => setQuality(idx)} disabled={busy}>
                          {t.label}<span className="seg-sub">{t.sub}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="field">
                    <div className="field-label">
                      <span>每个文件的目标大小</span>
                      <span className="hint">两遍编码，可能不够精确</span>
                    </div>
                    <div className="target-box">
                      <input type="number" min="0.1" max="100" step="0.1" value={targetGB}
                        onChange={(e) => setTargetGB(e.target.value)} disabled={busy} />
                      <span className="unit">GB</span>
                    </div>
                    <div className="target-estimate">体积按每个文件的时长单独换算码率，长片更准</div>
                  </div>
                )}

                <div className="field row">
                  <div>
                    <div className="field-label"><span>编码速度</span></div>
                    <select value={presetIdx} onChange={(e) => setPresetIdx(Number(e.target.value))} disabled={busy || (codec === 'h265' && hardware)}>
                      {(codec === 'av1' ? PRESETS_AV1.map((p, i) => ({ value: p.value, label: p.label, idx: i })) : PRESETS_H265.map((p, i) => ({ value: p, label: p, idx: i }))).map((p) => (
                        <option key={p.idx} value={p.idx}>{p.label}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <div className="field-label"><span>音轨</span></div>
                    <select value={audioMode} onChange={(e) => setAudioMode(e.target.value)} disabled={busy}>
                      <option value="copy">原样保留</option>
                      <option value="aac">转 AAC 128k</option>
                      <option value="none">移除音轨</option>
                    </select>
                  </div>
                  <div>
                    <div className="field-label"><span>同时压缩</span></div>
                    <select value={concurrency} onChange={(e) => setConcurrency(Number(e.target.value))} disabled={busy}>
                      <option value={1}>1 个</option>
                      <option value={2}>2 个（推荐）</option>
                      <option value={4}>4 个（吃 CPU）</option>
                    </select>
                  </div>
                </div>

                {codec === 'h265' && (
                  <div className="field">
                    <div className="toggle-row">
                      <div className="label">
                        硬件加速（VideoToolbox）
                        <small>更快但体积略大；开启后不支持两遍编码</small>
                      </div>
                      <label className="switch">
                        <input type="checkbox" checked={hardware}
                          onChange={(e) => setHardware(e.target.checked)} disabled={busy || mode === 'target'} />
                        <span className="slider" />
                      </label>
                    </div>
                  </div>
                )}
              </section>

              <div className="actionbar">
                {busy ? (
                  <button className="btn-ghost" onClick={handleCancelAll}>取消全部</button>
                ) : (
                  <button className="btn-primary" onClick={handleStart} disabled={!canStart}>
                    <svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z" /></svg>
                    开始压缩{queuedCount > 0 ? ` (${queuedCount})` : ''}
                  </button>
                )}
                <span className="note">
                  {busy ? `已完成 ${doneCount} / ${items.length}` : '输出文件自动生成在同目录，按编码格式加后缀'}
                </span>
              </div>
            </>
          )}
        </div>
      </main>

      <footer className="footer">
        <span>H.265 / AV1 · CRF 恒定质量 · 两遍编码可选</span>
        <span>文件全程在本机处理</span>
      </footer>
    </div>
  )
}

export default App
