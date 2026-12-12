import { useCallback, useEffect, useRef, useState } from 'react'
import { Events } from '@wailsio/runtime'
import {
  CancelCompress,
  CheckEncoders,
  CheckHWEncoders,
  CheckPlatform,
  CheckTools,
  LoadSettings,
  PickInputFiles,
  Probe,
  SaveSettings,
  StartCompress,
  TrialCompress,
} from '../bindings/changeme/compressservice'
import type {
  AppSettings,
  CompressOptions,
  CompressProgress,
  CompressResult,
  CompressError,
  CompressCancelled,
  FilesDroppedEvent,
  HWEncoder,
  MediaInfo,
  MediaStream,
  PlatformInfo,
  QualityScore,
  TrialResult,
  UserPreset,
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
  trial?: TrialResult
  trialing?: boolean
  keepStreams?: number[]
  showStreams?: boolean
}

interface Params {
  codec: Codec
  quality: number
  presetIdx: number
  audioMode: string
  hardware: boolean
  hwEncoder: string
  mode: Mode
  targetGB: string
  concurrency: number
}

const DEFAULT_PARAMS: Params = {
  codec: 'h265', quality: 1, presetIdx: 3, audioMode: 'copy',
  hardware: false, hwEncoder: '', mode: 'quality', targetGB: '2.5', concurrency: 2,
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

function qualityText(q?: QualityScore | null): string {
  if (!q || !q.label || q.label === '无法评估') return ''
  const parts: string[] = [q.label]
  if (q.psnr > 0) parts.push(`PSNR ${q.psnr.toFixed(1)} dB`)
  if (q.ssim > 0) parts.push(`SSIM ${q.ssim.toFixed(4)}`)
  return parts.join(' · ')
}

const STATUS_LABEL: Record<ItemStatus, string> = {
  queued: '排队中', compressing: '压缩中', done: '完成', error: '失败', cancelled: '已取消',
}

function App() {
  const [tools, setTools] = useState<string | null>(null)
  const [toolsErr, setToolsErr] = useState('')
  const [encoders, setEncoders] = useState<string[]>([])
  const [hwEncoders, setHWEncoders] = useState<HWEncoder[]>([])
  const [platform, setPlatform] = useState<PlatformInfo | null>(null)
  const [items, setItemsState] = useState<QueueItem[]>([])
  const [codec, setCodec] = useState<Codec>(DEFAULT_PARAMS.codec)
  const [quality, setQuality] = useState(DEFAULT_PARAMS.quality)
  const [presetIdx, setPresetIdx] = useState(DEFAULT_PARAMS.presetIdx)
  const [audioMode, setAudioMode] = useState(DEFAULT_PARAMS.audioMode)
  const [hardware, setHardware] = useState(DEFAULT_PARAMS.hardware)
  const [hwEncoder, setHWEncoder] = useState(DEFAULT_PARAMS.hwEncoder)
  const [mode, setMode] = useState<Mode>(DEFAULT_PARAMS.mode)
  const [targetGB, setTargetGB] = useState(DEFAULT_PARAMS.targetGB)
  const [concurrency, setConcurrency] = useState(DEFAULT_PARAMS.concurrency)
  const [presets, setPresets] = useState<UserPreset[]>([])
  const [presetName, setPresetName] = useState('')
  const [dragging, setDragging] = useState(false)
  const [globalError, setGlobalError] = useState('')
  const [settingsLoaded, setSettingsLoaded] = useState(false)

  const itemsRef = useRef<QueueItem[]>([])
  const seqRef = useRef(0)
  const eventBufferRef = useRef<Map<string, Array<(key: string) => void>>>(new Map())
  const paramsRef = useRef<Params>(DEFAULT_PARAMS)
  paramsRef.current = { codec, quality, presetIdx, audioMode, hardware, hwEncoder, mode, targetGB, concurrency }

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

  // 参数变化时保存设置（去重 + 延迟，避免拖动输入时频繁写盘）
  useEffect(() => {
    if (!settingsLoaded) return
    const timer = setTimeout(() => {
      const st: AppSettings = {
        ...paramsRef.current, codec: paramsRef.current.codec, mode: paramsRef.current.mode,
        presets,
      }
      void SaveSettings(st).catch(() => undefined)
    }, 400)
    return () => clearTimeout(timer)
  }, [codec, quality, presetIdx, audioMode, hardware, hwEncoder, mode, targetGB, concurrency, presets, settingsLoaded])

  const buildOptions = useCallback((item: QueueItem): CompressOptions => {
    const p = paramsRef.current
    return {
      inputPath: item.media.path,
      outputPath: '',
      codec: p.codec,
      crf: p.codec === 'av1' ? CRF_AV1[p.quality] : CRF_H265[p.quality],
      preset: p.codec === 'av1' ? PRESETS_AV1[p.presetIdx].value : PRESETS_H265[p.presetIdx],
      audioMode: p.audioMode,
      hardware: p.codec === 'h265' && p.hardware,
      hwEncoder: p.hwEncoder,
      keepStreams: item.keepStreams && item.keepStreams.length ? item.keepStreams : [],
      targetSizeMB: p.mode === 'target' ? Number(p.targetGB) * 1024 : 0,
    }
  }, [])

  const startTask = useCallback(async (item: QueueItem) => {
    setItems((prev) => prev.map((i) => i.key === item.key
      ? { ...i, status: 'compressing', progress: undefined, result: undefined, errorMsg: undefined, taskId: undefined }
      : i))
    try {
      const taskId = await StartCompress(buildOptions(item))
      setItems((prev) => prev.map((i) => i.key === item.key ? { ...i, taskId } : i))
      const buffered = eventBufferRef.current.get(taskId) || []
      eventBufferRef.current.delete(taskId)
      buffered.forEach((fn) => fn(item.key))
    } catch (e) {
      setItems((prev) => prev.map((i) => i.key === item.key
        ? { ...i, status: 'error', errorMsg: String((e as Error)?.message || e) }
        : i))
    }
  }, [buildOptions, setItems])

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
    CheckHWEncoders().then((list) => {
      setHWEncoders(list || [])
      setHWEncoder((cur) => cur || (list && list.length ? list[0].id : ''))
    }).catch(() => setHWEncoders([]))
    CheckPlatform().then(setPlatform).catch(() => undefined)
    LoadSettings().then((st) => {
      setCodec(st.codec === 'av1' ? 'av1' : 'h265')
      setQuality(st.quality >= 0 && st.quality <= 2 ? st.quality : 1)
      setPresetIdx(st.presetIdx >= 0 && st.presetIdx <= 5 ? st.presetIdx : 3)
      setAudioMode(st.audioMode || 'copy')
      setHardware(!!st.hardware)
      setHWEncoder(st.hwEncoder || '')
      setMode(st.mode === 'target' ? 'target' : 'quality')
      setTargetGB(st.targetGB || '2.5')
      setConcurrency([1, 2, 4].includes(st.concurrency) ? st.concurrency : 2)
      setPresets(Array.isArray(st.presets) ? st.presets : [])
      setSettingsLoaded(true)
    }).catch(() => setSettingsLoaded(true))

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

  const handleTrial = useCallback(async (item: QueueItem) => {
    setItems((prev) => prev.map((i) => i.key === item.key ? { ...i, trialing: true, trial: undefined } : i))
    try {
      const res = await TrialCompress({ options: buildOptions(item), startSec: 0, durationSec: 20 })
      setItems((prev) => prev.map((i) => i.key === item.key ? { ...i, trialing: false, trial: res } : i))
    } catch (e) {
      setItems((prev) => prev.map((i) => i.key === item.key
        ? { ...i, trialing: false, errorMsg: `试压失败: ${String((e as Error)?.message || e)}` }
        : i))
    }
  }, [buildOptions, setItems])

  const toggleStream = useCallback((item: QueueItem, stream: MediaStream) => {
    const videos = (item.media.streams || []).filter((s) => s.type === 'video').map((s) => s.index)
    const current = item.keepStreams && item.keepStreams.length
      ? item.keepStreams : (item.media.streams || []).map((s) => s.index)
    let next: number[]
    if (current.includes(stream.index)) {
      if (stream.type === 'video' && videos.filter((v) => current.includes(v)).length <= 1) return
      next = current.filter((i) => i !== stream.index)
    } else {
      next = [...current, stream.index].sort((a, b) => a - b)
    }
    setItems((prev) => prev.map((i) => i.key === item.key ? { ...i, keepStreams: next } : i))
  }, [setItems])

  const savePreset = useCallback(() => {
    const name = presetName.trim()
    if (!name) return
    const p = paramsRef.current
    const preset: UserPreset = {
      name, codec: p.codec, quality: p.quality, presetIdx: p.presetIdx,
      audioMode: p.audioMode, hardware: p.hardware, hwEncoder: p.hwEncoder,
      mode: p.mode, targetGB: p.targetGB,
    }
    setPresets((prev) => [...prev.filter((x) => x.name !== name), preset])
    setPresetName('')
  }, [])

  const applyPreset = useCallback((p: UserPreset) => {
    setCodec(p.codec === 'av1' ? 'av1' : 'h265')
    setQuality(p.quality)
    setPresetIdx(p.presetIdx)
    setAudioMode(p.audioMode)
    setHardware(!!p.hardware)
    setHWEncoder(p.hwEncoder || '')
    setMode(p.mode === 'target' ? 'target' : 'quality')
    setTargetGB(p.targetGB || '2.5')
  }, [])

  const busy = items.some((i) => i.status === 'compressing')
  const queuedCount = items.filter((i) => i.status === 'queued').length
  const doneCount = items.filter((i) => i.status === 'done').length
  const encAv1 = encoders.includes('av1')
  const encH265 = encoders.includes('h265')
  const canStart = queuedCount > 0 && !!tools && encoders.length > 0
  const hwAvailable = hardware && hwEncoders.length > 0
  const osName = platform?.os === 'windows' ? 'Windows' : platform?.os === 'linux' ? 'Linux' : 'macOS'

  return (
    <div
      className="app"
      data-file-drop-target
      style={{ '--traffic-safe': platform?.os === 'darwin' ? '70px' : '0px' } as React.CSSProperties}
    >
      <header className="topbar">
        <div className="brand-mark">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M12 3v12M12 15l-4-4M12 15l4-4" strokeLinecap="round" strokeLinejoin="round" />
            <rect x="3" y="17" width="18" height="3" rx="1" />
          </svg>
        </div>
        <div className="brand-text">
          <h1>视频压缩</h1>
          <span className="subtitle">H.265 / AV1 · 本地处理，不上传</span>
        </div>
        <div className="tool-status">
          <span className={`dot ${toolsErr ? 'err' : tools ? 'ok' : ''}`} />
          {toolsErr ? 'FFmpeg 不可用' : tools ? `FFmpeg ${tools} · ${osName}` : '检测中…'}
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
                      {(item.media.streams?.length || 0) > 2 && (
                        <div className="qstream-area">
                          <button className="btn-mini" onClick={() => setItems((prev) => prev.map((i) => i.key === item.key ? { ...i, showStreams: !i.showStreams } : i))} disabled={busy}>
                            {item.showStreams ? '收起轨道' : `轨道 ${(item.media.streams || []).filter((s) => s.type !== 'video').length} 条`}
                          </button>
                          {item.showStreams && (
                            <div className="stream-list">
                              {(item.media.streams || []).filter((s) => s.type !== 'video').map((s) => {
                                const keep = item.keepStreams && item.keepStreams.length
                                  ? item.keepStreams.includes(s.index) : true
                                return (
                                  <label key={s.index} className="stream-row">
                                    <input type="checkbox" checked={keep} onChange={() => toggleStream(item, s)} disabled={busy} />
                                    <span className="stream-tag">{s.type === 'audio' ? '音频' : '字幕'}</span>
                                    <span>#{s.index} {s.codec}{s.channels ? ` · ${s.channels}ch` : ''}{s.language && s.language !== 'und' ? ` · ${s.language}` : ''}</span>
                                    {s.title && <span className="stream-title">{s.title}</span>}
                                  </label>
                                )
                              })}
                              <div className="hint-line">取消勾选即剔除该轨；字幕会以 mov_text 封装进 MP4</div>
                            </div>
                          )}
                        </div>
                      )}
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
                          <div>输出 {formatBytes(item.result.outputBytes)} · 节省 {((1 - item.result.ratio) * 100).toFixed(0)}% · 耗时 {formatDuration(item.result.durationSec)}</div>
                          {qualityText(item.result.quality) && <div className="qquality">画质 {qualityText(item.result.quality)}</div>}
                        </div>
                      )}
                      {item.trial && (
                        <div className="qtrial">
                          <b>试压结果</b>：20 秒样片 {formatBytes(item.trial.outputBytes)}（原片约 {formatBytes(item.trial.originalBytes)}）· 预估全片 {item.trial.estimatedMB.toFixed(2)} MB · {qualityText(item.trial.quality)}
                        </div>
                      )}
                      {item.trialing && <div className="qtrial pending">试压中…</div>}
                      {(item.status === 'error' || item.status === 'cancelled') && (
                        <div className="qresult err">{item.status === 'cancelled' ? '已取消' : (item.errorMsg || '压缩失败')}</div>
                      )}
                      {item.status !== 'compressing' && (
                        <button className="btn-mini trial-btn" onClick={() => void handleTrial(item)} disabled={item.trialing}>
                          {item.trialing ? '试压中…' : '试压 20 秒'}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </section>

              <section className="section">
                <h3 className="section-title"><span className="num">1</span>自定义档位</h3>
                <div className="preset-row">
                  <select value="" onChange={(e) => {
                    const p = presets.find((x) => x.name === e.target.value)
                    if (p) applyPreset(p)
                  }} disabled={busy}>
                    <option value="">选择已保存的档位…</option>
                    {presets.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
                  </select>
                  <input type="text" placeholder="档位名称" value={presetName}
                    onChange={(e) => setPresetName(e.target.value)} disabled={busy} />
                  <button className="btn-mini" onClick={savePreset} disabled={busy || !presetName.trim()}>保存当前</button>
                  <button className="btn-mini danger" onClick={() => {
                    const sel = presets.find((x) => x.name === presetName)
                    if (sel) setPresets((prev) => prev.filter((x) => x.name !== presetName))
                  }} disabled={busy || !presets.some((x) => x.name === presetName)}>删除</button>
                </div>
                <div className="hint-line">参数改动会自动记住，下次打开直接沿用</div>
              </section>

              <section className="section">
                <h3 className="section-title"><span className="num">2</span>编码格式</h3>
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
                <h3 className="section-title"><span className="num">3</span>压缩方式</h3>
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
                <h3 className="section-title"><span className="num">4</span>编码参数</h3>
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
                    <select value={presetIdx} onChange={(e) => setPresetIdx(Number(e.target.value))} disabled={busy || hwAvailable}>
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

                {codec === 'h265' && hwEncoders.length > 0 && (
                  <div className="field">
                    <div className="toggle-row">
                      <div className="label">
                        硬件加速
                        <small>更快但体积略大；开启后不支持两遍编码</small>
                      </div>
                      <label className="switch">
                        <input type="checkbox" checked={hardware}
                          onChange={(e) => setHardware(e.target.checked)} disabled={busy || mode === 'target'} />
                        <span className="slider" />
                      </label>
                    </div>
                    {hardware && (
                      <div className="field" style={{ marginTop: 10 }}>
                        <div className="field-label"><span>硬件编码器</span></div>
                        <select value={hwEncoder} onChange={(e) => setHWEncoder(e.target.value)} disabled={busy || mode === 'target'}>
                          {hwEncoders.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
                        </select>
                      </div>
                    )}
                  </div>
                )}
                {codec === 'h265' && hwEncoders.length === 0 && (
                  <div className="hint-line">本机 ffmpeg 未编译硬件 H.265 编码器，使用 CPU 软编码</div>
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
        <span>H.265 / AV1 · CRF 恒定质量 · 试压 + 画质评分 · {osName}</span>
        <span>文件全程在本机处理</span>
      </footer>
    </div>
  )
}

export default App
