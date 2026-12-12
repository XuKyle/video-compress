import { useCallback, useEffect, useRef, useState } from 'react'
import { Events } from '@wailsio/runtime'
import {
  CancelCompress,
  CheckEncoders,
  CheckHWEncoders,
  CheckPlatform,
  CheckTools,
  ClearHistory,
  DeleteHistory,
  DeleteOutput,
  EstimateSize,
  InstallFFmpeg,
  LoadHistory,
  LoadSettings,
  OpenFFmpegPage,
  PickFFmpegDir,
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
  HistoryEntry,
  CompressError,
  CompressCancelled,
  FFmpegProgress,
  FilesDroppedEvent,
  HWEncoder,
  MediaInfo,
  MediaStream,
  PlatformInfo,
  QualityScore,
  SizeEstimate,
  TrialResult,
  UserPreset,
} from '../bindings/changeme/models'
import {
  AppFilesDropped,
  CompressCancelled as CancelledEvent,
  CompressDone,
  CompressError as ErrorEvent,
  CompressProgress as ProgressEvent,
  FfmpegProgress,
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
const SPEED_LABEL: Record<string, string> = {
  ultrafast: '极快', veryfast: '很快', fast: '快', medium: '均衡', slow: '慢', slower: '很慢',
}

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

interface SelOption {
  value: string
  label: string
  desc?: string
  disabled?: boolean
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

/** bitrateKbps 存的是 kbps，小于 1000 时按 kbps 显示，避免出现 816.5 Mbps 这种假数字 */
function formatBitrate(kbps: number): string {
  if (!kbps || kbps <= 0) return '—'
  return kbps >= 1000 ? `${(kbps / 1000).toFixed(2)} Mbps` : `${Math.round(kbps)} kbps`
}

/** 每像素码率：判断源文件是否已经被压得很狠（<0.06 基本没有压缩空间了） */
function bitsPerPixel(m: MediaInfo): number {
  if (!m.width || !m.height || !m.fps || !m.bitrateKbps) return 0
  return (m.bitrateKbps * 1000) / (m.width * m.height * m.fps)
}

function formatWhen(iso: string): string {
  const d = new Date(iso)
  if (!iso || isNaN(d.getTime())) return '—'
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}月${d.getDate()}日 ${p(d.getHours())}:${p(d.getMinutes())}`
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

/** 自定义下拉：替换原生 select，样式可控、支持项内删除。 */
function Selector({
  value, options, onChange, placeholder, onDelete, disabled,
}: {
  value: string
  options: SelOption[]
  onChange: (v: string) => void
  placeholder?: string
  onDelete?: (v: string) => void
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  // 菜单展开方向与对齐方式按实际可用空间算，避免贴底/贴右被裁掉。
  const [dropUp, setDropUp] = useState(false)
  const [alignRight, setAlignRight] = useState(false)
  const [maxHeight, setMaxHeight] = useState<number | undefined>(undefined)
  const boxRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDoc = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false)
    }
    // 滚动或缩放后菜单会错位，直接关掉比重新定位更稳。
    const onScroll = () => setOpen(false)
    document.addEventListener('mousedown', onDoc)
    window.addEventListener('resize', onScroll)
    document.addEventListener('scroll', onScroll, true)
    return () => {
      document.removeEventListener('mousedown', onDoc)
      window.removeEventListener('resize', onScroll)
      document.removeEventListener('scroll', onScroll, true)
    }
  }, [open])

  const toggle = () => {
    if (open) { setOpen(false); return }
    const btn = boxRef.current?.querySelector('.sel-btn')
    if (btn) {
      const r = btn.getBoundingClientRect()
      // 绝对定位的菜单会被最近的滚动祖先（.main）裁剪，所以拿它当边界而不是整个窗口。
      const clamp = (boxRef.current?.closest('.main') as HTMLElement | null)?.getBoundingClientRect()
      const top = clamp ? clamp.top : 0
      const bottom = clamp ? clamp.bottom : window.innerHeight
      const right = clamp ? clamp.right : window.innerWidth
      const gap = 8
      // 预估菜单高度：每项约 36px
      const want = Math.min(260, options.length * 36 + 10)
      // 方向统一按行判断：用固定的参考高度而不是各自菜单高度，
      // 这样同一行里的几个下拉（如编码速度/音轨/同时压缩）会朝同一方向展开，不会一上一下。
      const ROW_REF = 220
      const spaceBelow = bottom - r.bottom - gap
      const spaceAbove = r.top - top - gap
      const up = spaceBelow < ROW_REF && spaceAbove > spaceBelow
      setDropUp(up)
      setMaxHeight(Math.min(want, Math.max(88, up ? spaceAbove : spaceBelow)))
      setAlignRight(r.left + Math.max(r.width, 216) > right - 10)
    }
    setOpen(true)
  }

  const cur = options.find((o) => o.value === value)

  return (
    <div className="sel" ref={boxRef}>
      <button
        type="button"
        className={`sel-btn ${open ? 'open' : ''}`}
        disabled={disabled}
        onClick={toggle}
      >
        <span className="sel-val">{cur ? cur.label : (placeholder || '请选择')}</span>
        <svg className="sel-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
          <path d="M6 9l6 6 6-6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div
          className={`sel-menu ${dropUp ? 'up' : ''} ${alignRight ? 'right' : ''}`}
          role="listbox"
          style={maxHeight ? { maxHeight } : undefined}
        >
          {options.map((o) => (
            <div
              key={o.value}
              role="option"
              aria-selected={o.value === value}
              className={`sel-item ${o.value === value ? 'on' : ''} ${o.disabled ? 'dis' : ''}`}
              onClick={() => { if (o.disabled) return; onChange(o.value); setOpen(false) }}
            >
              <span className="sel-item-main">{o.label}</span>
              {o.desc && <span className="sel-item-desc">{o.desc}</span>}
              {onDelete && o.value !== '' && !o.disabled && (
                <button
                  type="button"
                  className="sel-del"
                  title="删除此档位"
                  onClick={(e) => { e.stopPropagation(); onDelete(o.value) }}
                >×</button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function App() {
  const [tools, setTools] = useState<string | null>(null)
  const [toolsErr, setToolsErr] = useState('')
  const [showFFmpeg, setShowFFmpeg] = useState(false)
  const [installing, setInstalling] = useState(false)
  const [installPct, setInstallPct] = useState(0)
  const [installErr, setInstallErr] = useState('')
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
  const [selectedPreset, setSelectedPreset] = useState('')
  const [savingPreset, setSavingPreset] = useState(false)
  const [presetName, setPresetName] = useState('')
  const [dragging, setDragging] = useState(false)
  const [globalError, setGlobalError] = useState('')
  const [settingsLoaded, setSettingsLoaded] = useState(false)
  // 删除输出需要二次确认：存 key 而不是布尔值，避免多个条目同时进入确认态
  const [confirmDel, setConfirmDel] = useState<string | null>(null)
  const [history, setHistory] = useState<HistoryEntry[]>([])
  const [showHistory, setShowHistory] = useState(false)
  // 压缩前的体积预估（参数或首个文件变化时重算，带防抖）
  const [estimate, setEstimate] = useState<SizeEstimate | null>(null)
  const [estimating, setEstimating] = useState(false)

  const itemsRef = useRef<QueueItem[]>([])
  const seqRef = useRef(0)
  const eventBufferRef = useRef<Map<string, Array<(key: string) => void>>>(new Map())
  const paramsRef = useRef<Params>(DEFAULT_PARAMS)
  const skipPresetResetRef = useRef(false)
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

  // 参数被手改 → 已偏离已存档位，回到「自定义参数」
  useEffect(() => {
    if (skipPresetResetRef.current) {
      skipPresetResetRef.current = false
      return
    }
    setSelectedPreset('')
  }, [codec, quality, presetIdx, audioMode, hardware, hwEncoder, mode, targetGB])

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

  // 预估只针对队列里的第一个文件：参数是全局共享的，逐条算会让 ffprobe 反复跑。
  // 拖入新文件、改参数都会重算，防抖 320ms 避免拖输入框时卡顿。
  const estimateKey = (items[0]?.keepStreams || []).join(',')
  const estimatePath = items[0]?.media?.path || ''
  useEffect(() => {
    const item = itemsRef.current[0]
    if (!item?.media?.path) {
      setEstimate(null)
      setEstimating(false)
      return
    }
    let alive = true
    setEstimating(true)
    const timer = setTimeout(() => {
      EstimateSize(buildOptions(item))
        .then((e) => { if (alive) setEstimate(e) })
        .catch(() => { if (alive) setEstimate(null) })
        .finally(() => { if (alive) setEstimating(false) })
    }, 320)
    return () => { alive = false; clearTimeout(timer) }
  }, [estimatePath, estimateKey, codec, quality, presetIdx, audioMode, hardware, hwEncoder, mode, targetGB, buildOptions])

  const estSrcBytes = items[0]?.media?.sizeBytes || 0
  const estGrew = !!estimate && estSrcBytes > 0 && estimate.estimatedBytes >= estSrcBytes
  const estPct = estimate && estSrcBytes > 0 ? Math.round((estimate.estimatedBytes / estSrcBytes - 1) * 100) : 0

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

  // 工具链检测：FFmpeg / 编码器 / 硬件编码器 / 平台（装完 FFmpeg 后可重跑）
  const refreshTools = useCallback(async (autoOpen = false) => {
    try {
      setTools(await CheckTools())
      setToolsErr('')
    } catch (e) {
      setTools(null)
      setToolsErr(String((e as Error)?.message || e))
      if (autoOpen) setShowFFmpeg(true)
    }
    CheckEncoders().then((list) => setEncoders(list || [])).catch(() => setEncoders([]))
    CheckHWEncoders().then((list) => {
      setHWEncoders(list || [])
      setHWEncoder((cur) => cur || (list && list.length ? list[0].id : ''))
    }).catch(() => setHWEncoders([]))
    CheckPlatform().then(setPlatform).catch(() => undefined)
  }, [])

  const handleInstallFFmpeg = useCallback(async () => {
    setInstalling(true)
    setInstallErr('')
    setInstallPct(0)
    try {
      const st = await InstallFFmpeg()
      if (st?.ok) {
        await refreshTools()
        setShowFFmpeg(false)
      } else {
        setInstallErr(st?.hint || '安装完成但仍无法运行 FFmpeg')
      }
    } catch (e) {
      setInstallErr(String((e as Error)?.message || e))
    } finally {
      setInstalling(false)
    }
  }, [refreshTools])

  const handlePickFFmpeg = useCallback(async () => {
    setInstallErr('')
    try {
      const st = await PickFFmpegDir()
      if (st?.ok) {
        await refreshTools()
        setShowFFmpeg(false)
      } else if (st?.hint) {
        setInstallErr(st.hint)
      }
    } catch (e) {
      setInstallErr(String((e as Error)?.message || e))
    }
  }, [refreshTools])

  useEffect(() => {
    void refreshTools(true)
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
    const offFF = Events.On(FfmpegProgress, (ev) => {
      const p = ev.data as FFmpegProgress
      setInstallPct(p?.percent || 0)
    })
    return () => { offProgress(); offDone(); offError(); offCancel(); offFF() }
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

  // 输出比原文件大时，提供一键删除产物（第一次点击进入确认态，第二次才真删）
  const handleDeleteOutput = useCallback(async (item: QueueItem) => {
    if (!item.result) return
    if (confirmDel !== item.key) {
      setConfirmDel(item.key)
      return
    }
    try {
      await DeleteOutput(item.result.outputPath)
      setItems((prev) => prev.filter((i) => i.key !== item.key))
      setGlobalError('')
    } catch (e) {
      setGlobalError(`删除输出失败：${String((e as Error)?.message || e)}`)
    } finally {
      setConfirmDel(null)
    }
  }, [confirmDel, setItems])

  // ===== 压缩历史 =====
  const openHistory = useCallback(() => {
    setShowHistory(true)
    LoadHistory()
      .then((list) => setHistory(list ?? []))
      .catch((e) => setGlobalError(`读取历史失败：${String((e as Error)?.message || e)}`))
  }, [])

  const handleClearHistory = useCallback(async () => {
    try {
      await ClearHistory()
      setHistory([])
    } catch (e) {
      setGlobalError(`清空历史失败：${String((e as Error)?.message || e)}`)
    }
  }, [])

  const handleDeleteHistory = useCallback(async (id: string) => {
    try {
      await DeleteHistory(id)
      setHistory((prev) => prev.filter((x) => x.id !== id))
    } catch (e) {
      setGlobalError(`删除记录失败：${String((e as Error)?.message || e)}`)
    }
  }, [])

  // 把历史里存的编码参数还原到面板上（CRF / preset 反查档位下标）
  const applyFromHistory = useCallback((e: HistoryEntry) => {
    const isAv1 = e.codec === 'av1'
    const qIdx = (isAv1 ? CRF_AV1 : CRF_H265).indexOf(e.crf)
    const presetValues = isAv1 ? PRESETS_AV1.map((p) => p.value) : PRESETS_H265
    const pIdx = presetValues.indexOf(e.preset)
    skipPresetResetRef.current = true
    setCodec(isAv1 ? 'av1' : 'h265')
    setQuality(qIdx >= 0 ? qIdx : 1)
    setPresetIdx(pIdx >= 0 ? pIdx : 3)
    setAudioMode(e.audioMode || 'copy')
    setHardware(!!e.hardware)
    setHWEncoder(e.hwEncoder || '')
    setMode(e.targetSizeMB > 0 ? 'target' : 'quality')
    if (e.targetSizeMB > 0) setTargetGB(String(Math.round((e.targetSizeMB / 1024) * 100) / 100))
    setSelectedPreset('')
  }, [])

  const handleReplay = useCallback(async (e: HistoryEntry) => {
    applyFromHistory(e)
    setShowHistory(false)
    await addPaths([e.inputPath])
  }, [applyFromHistory, addPaths])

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

  const applyPreset = useCallback((p: UserPreset) => {
    skipPresetResetRef.current = true
    setCodec(p.codec === 'av1' ? 'av1' : 'h265')
    setQuality(p.quality)
    setPresetIdx(p.presetIdx)
    setAudioMode(p.audioMode)
    setHardware(!!p.hardware)
    setHWEncoder(p.hwEncoder || '')
    setMode(p.mode === 'target' ? 'target' : 'quality')
    setTargetGB(p.targetGB || '2.5')
    setSelectedPreset(p.name)
  }, [])

  const handlePresetSelect = useCallback((name: string) => {
    if (!name) { setSelectedPreset(''); return }
    const p = presets.find((x) => x.name === name)
    if (p) applyPreset(p)
  }, [presets, applyPreset])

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
    setSelectedPreset(name)
    setPresetName('')
    setSavingPreset(false)
  }, [presetName])

  const deletePreset = useCallback((name: string) => {
    setPresets((prev) => prev.filter((x) => x.name !== name))
    setSelectedPreset((cur) => (cur === name ? '' : cur))
  }, [])

  const busy = items.some((i) => i.status === 'compressing')
  const queuedCount = items.filter((i) => i.status === 'queued').length
  const doneCount = items.filter((i) => i.status === 'done').length
  const encAv1 = encoders.includes('av1')
  const encH265 = encoders.includes('h265')
  const canStart = queuedCount > 0 && !!tools && encoders.length > 0
  const hwAvailable = hardware && hwEncoders.length > 0
  const osName = platform?.os === 'windows' ? 'Windows' : platform?.os === 'linux' ? 'Linux' : 'macOS'
  const isMac = platform?.os !== 'windows' && platform?.os !== 'linux'
  const modLabel = isMac ? '⌘' : 'Ctrl+'

  // 快捷键：⌘/Ctrl+O 添加文件，⌘/Ctrl+Enter 开始压缩，Esc 取消
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey
      if (mod && e.key.toLowerCase() === 'o') {
        e.preventDefault()
        if (!busy) void handlePick()
        return
      }
      if (mod && e.key === 'Enter') {
        e.preventDefault()
        if (!busy && canStart) handleStart()
        return
      }
      if (mod && e.key.toLowerCase() === 'w' && showHistory) {
        e.preventDefault()
        setShowHistory(false)
        return
      }
      if (e.key === 'Escape' && showHistory) {
        e.preventDefault()
        setShowHistory(false)
        return
      }
      if (e.key === 'Escape' && showFFmpeg && !installing) {
        e.preventDefault()
        setShowFFmpeg(false)
        return
      }
      if (e.key === 'Escape' && busy) {
        e.preventDefault()
        void handleCancelAll()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, canStart, handlePick, handleStart, handleCancelAll, showHistory, showFFmpeg, installing])

  const presetOptions: SelOption[] = [
    { value: '', label: '自定义参数', desc: '当前未套用档位' },
    ...(presets.length === 0
      ? [{ value: '__none', label: '还没有保存的档位', desc: '点右侧「+ 保存」创建', disabled: true }]
      : presets.map((p) => ({
          value: p.name,
          label: p.name,
          desc: `${p.codec === 'av1' ? 'AV1' : 'H.265'} · ${p.mode === 'target' ? `目标 ${p.targetGB} GB` : `CRF ${(p.codec === 'av1' ? CRF_AV1 : CRF_H265)[p.quality] ?? '—'}`}`,
        }))),
  ]
  const speedOptions: SelOption[] = codec === 'av1'
    ? PRESETS_AV1.map((p, i) => ({ value: String(i), label: p.label, desc: `preset ${p.value}` }))
    : PRESETS_H265.map((p, i) => ({ value: String(i), label: SPEED_LABEL[p] || p, desc: p }))
  const audioOptions: SelOption[] = [
    { value: 'copy', label: '原样保留', desc: '不重新编码' },
    { value: 'aac', label: '转 AAC 128k', desc: '兼容性更好' },
    { value: 'none', label: '移除音轨' },
  ]
  const concurrencyOptions: SelOption[] = [
    { value: '1', label: '1 个' },
    { value: '2', label: '2 个', desc: '推荐' },
    { value: '4', label: '4 个', desc: '吃 CPU' },
  ]

  return (
    <div
      className="app"
      data-file-drop-target
      style={{ '--traffic-safe': platform?.os === 'darwin' ? '70px' : '0px' } as React.CSSProperties}
    >
      <header className="topbar">
        <div className="brand-mark">
          <img src="/brand.png" alt="视频压缩" draggable={false} loading="eager" />
        </div>
        <div className="brand-text">
          <h1>视频压缩</h1>
          <span className="subtitle">H.265 / AV1 · 本地处理，不上传</span>
        </div>
        <div className="topbar-right">
          <button className="btn-mini" onClick={openHistory} title="查看压缩历史">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" className="btn-ico">
              <circle cx="12" cy="12" r="8.5" />
              <path d="M12 7.5V12l3 2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            历史
          </button>
          <button
            type="button"
            className={`tool-status ${toolsErr ? 'clickable' : ''}`}
            onClick={toolsErr ? () => setShowFFmpeg(true) : undefined}
            title={toolsErr ? '点击安装 FFmpeg' : ''}
          >
            <span className={`dot ${toolsErr ? 'err' : tools ? 'ok' : ''}`} />
            {toolsErr ? 'FFmpeg 不可用 · 点击安装' : tools ? `FFmpeg ${tools} · ${osName}` : '检测中…'}
          </button>
        </div>
      </header>

      <main className="main">
        <div className="wrap">
          {globalError && <div className="global-error">{globalError}</div>}

          <div className="layout">
            <div className={`col-main ${items.length ? 'has-items' : ''}`}>
              {items.length === 0 ? (
                <div
                  className={`dropzone empty ${dragging ? 'dragging' : ''}`}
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
                  <h2>拖入视频开始压缩</h2>
                  <p>支持多选 · 拖到窗口任意位置，或 <span className="link">点击选择文件</span></p>
                  <p className="drop-hint">右侧可先调好参数再拖文件，设置会自动记住</p>
                </div>
              ) : (
                <>
                  <section className="panel">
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
                            {item.media.bitrateKbps > 0 && <span>{formatBitrate(item.media.bitrateKbps)}</span>}
                            {item.media.videoCodec && <span>{item.media.videoCodec.toUpperCase()}</span>}
                          </div>
                          {mode === 'quality' && item.status !== 'compressing' && bitsPerPixel(item.media) > 0 && bitsPerPixel(item.media) < 0.06 && (
                            <div className="qwarn">
                              源文件已经压得很狠了（{formatBitrate(item.media.bitrateKbps)} · {bitsPerPixel(item.media).toFixed(2)} bit/像素），
                              画质模式重编码体积很可能不降反升；想让它更小就用「目标体积」或「高压缩」档。
                            </div>
                          )}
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
                                  <div className="hint-line">取消勾选即剔除该轨；字幕以 mov_text 封装进 MP4</div>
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
                          {item.status === 'done' && item.result && (() => {
                            const r = item.result
                            const grew = r.ratio >= 1
                            return (
                              <div className={`qresult ${grew ? 'grew' : ''}`}>
                                <div>
                                  输出 {formatBytes(r.outputBytes)} ·{' '}
                                  {grew
                                    ? `比原文件大 ${((r.ratio - 1) * 100).toFixed(0)}%`
                                    : `节省 ${((1 - r.ratio) * 100).toFixed(0)}%`}
                                  {' '}· 耗时 {formatDuration(r.durationSec)}
                                </div>
                                {grew && (
                                  <div className="qresult-tip">
                                    这个源文件本来码率就低，按「画质优先」重编码只会更占空间（CRF 保的是画质，不是体积）。
                                    想变小请用「目标体积」模式或「高压缩」档；也可以删掉这个输出、继续用原文件。
                                  </div>
                                )}
                                {qualityText(r.quality) && <div className="qquality">画质 {qualityText(r.quality)}</div>}
                                {grew && (
                                  <div className="qresult-actions">
                                    <button
                                      className={`btn-mini ${confirmDel === item.key ? 'danger' : ''}`}
                                      onClick={() => void handleDeleteOutput(item)}
                                      disabled={busy}
                                    >
                                      {confirmDel === item.key ? '确认删除输出' : '删除输出'}
                                    </button>
                                    {confirmDel === item.key && (
                                      <button className="btn-mini" onClick={() => setConfirmDel(null)}>取消</button>
                                    )}
                                  </div>
                                )}
                              </div>
                            )
                          })()}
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

                  <div className="actionbar">
                    <span className="note">
                      {busy ? `已完成 ${doneCount} / ${items.length}` : '输出自动生成在同目录，按编码加后缀'}
                    </span>
                    {busy ? (
                      <button className="btn-ghost" onClick={handleCancelAll}>取消全部</button>
                    ) : (
                      <button className="btn-primary" onClick={handleStart} disabled={!canStart}>
                        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z" /></svg>
                        开始压缩{queuedCount > 0 ? ` (${queuedCount})` : ''}
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>

            <div className="col-side">
              <section className="panel params-panel">
                <div className="preset-bar">
                  <Selector
                    value={selectedPreset}
                    options={presetOptions}
                    onChange={handlePresetSelect}
                    onDelete={deletePreset}
                    placeholder="套用已存档位"
                    disabled={busy}
                  />
                  <button
                    className={`btn-mini ${savingPreset ? 'on' : ''}`}
                    onClick={() => { setSavingPreset((v) => !v); setPresetName('') }}
                    disabled={busy}
                  >{savingPreset ? '取消' : '+ 保存'}</button>
                </div>
                {savingPreset && (
                  <div className="preset-save">
                    <input
                      type="text"
                      autoFocus
                      placeholder="档位名称，如「番剧省空间」"
                      value={presetName}
                      onChange={(e) => setPresetName(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') savePreset() }}
                    />
                    <button className="btn-mini primary" onClick={savePreset} disabled={!presetName.trim()}>确定</button>
                  </div>
                )}

                <div className="divider" />

                <div className="pgroup">
                  <div className="pgroup-label">编码格式</div>
                  <div className="seg">
                    <button className={codec === 'h265' ? 'active' : ''} onClick={() => { setCodec('h265'); setHardware(false) }} disabled={busy || !encH265}>
                      H.265<span className="seg-sub">兼容最佳 · 默认</span>
                    </button>
                    <button className={codec === 'av1' ? 'active' : ''} onClick={() => setCodec('av1')} disabled={busy || !encAv1}>
                      AV1<span className="seg-sub">省 15–20% · 较慢</span>
                    </button>
                  </div>
                  {!encAv1 && <div className="hint-line">本机 ffmpeg 无 AV1 编码器</div>}
                </div>

                <div className="pgroup">
                  <div className="pgroup-label">压缩方式</div>
                  <div className="seg">
                    <button className={mode === 'quality' ? 'active' : ''} onClick={() => setMode('quality')} disabled={busy}>
                      按质量<span className="seg-sub">自动分配码率</span>
                    </button>
                    <button className={mode === 'target' ? 'active' : ''} onClick={() => setMode('target')} disabled={busy}>
                      按体积<span className="seg-sub">两遍编码</span>
                    </button>
                  </div>
                </div>

                {mode === 'quality' ? (
                  <div className="pgroup">
                    <div className="pgroup-label">
                      画质档位
                      <span className="plabel-hint">{codec === 'av1' ? `CRF ${CRF_AV1[quality]}` : `CRF ${CRF_H265[quality]}`}</span>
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
                  <div className="pgroup">
                    <div className="pgroup-label">
                      每个文件目标大小
                      <span className="plabel-hint">两遍编码</span>
                    </div>
                    <div className="target-box">
                      <input type="number" min="0.1" max="100" step="0.1" value={targetGB}
                        onChange={(e) => setTargetGB(e.target.value)} disabled={busy} />
                      <span className="unit">GB</span>
                    </div>
                    <div className="hint-line">按每个文件时长单独换算码率</div>
                  </div>
                )}

                <div className="pgroup">
                  <div className="grid-3">
                    <div>
                      <div className="plabel">编码速度</div>
                      <Selector
                        value={String(presetIdx)}
                        options={speedOptions}
                        onChange={(v) => setPresetIdx(Number(v))}
                        disabled={busy || hwAvailable}
                      />
                    </div>
                    <div>
                      <div className="plabel">音轨</div>
                      <Selector value={audioMode} options={audioOptions} onChange={setAudioMode} disabled={busy} />
                    </div>
                    <div>
                      <div className="plabel">同时压缩</div>
                      <Selector value={String(concurrency)} options={concurrencyOptions} onChange={(v) => setConcurrency(Number(v))} disabled={busy} />
                    </div>
                  </div>
                </div>

                {codec === 'h265' && hwEncoders.length > 0 && (
                  <div className="pgroup hw-group">
                    <label className="switch-row">
                      <span className="switch-label">
                        硬件加速
                        <small>更快但体积略大 · 不支持两遍编码</small>
                      </span>
                      <span className="switch">
                        <input type="checkbox" checked={hardware}
                          onChange={(e) => setHardware(e.target.checked)} disabled={busy || mode === 'target'} />
                        <span className="slider" />
                      </span>
                    </label>
                    {hardware && (
                      <div className="hw-picker">
                        <Selector
                          value={hwEncoder}
                          options={hwEncoders.map((h) => ({ value: h.id, label: h.name }))}
                          onChange={setHWEncoder}
                          disabled={busy || mode === 'target'}
                        />
                      </div>
                    )}
                  </div>
                )}
                {codec === 'h265' && hwEncoders.length === 0 && (
                  <div className="hint-line">本机无硬件 H.265 编码器，使用 CPU 软编码</div>
                )}

                {items[0]?.media && (
                  <div className={`estimate-card${estimating ? ' busy' : ''}${estGrew ? ' grew' : ''}`}>
                    <div className="estimate-top">
                      <span className="estimate-title">预计输出</span>
                      {estimate ? (
                        <>
                          <span className="estimate-num">{formatBytes(estimate.estimatedBytes)}</span>
                          {estSrcBytes > 0 && (
                            <span className="estimate-delta">
                              {estPct >= 0 ? `比原文件大 ${estPct}%` : `省 ${-estPct}%`}
                            </span>
                          )}
                        </>
                      ) : (
                        <span className="estimate-num dim">{estimating ? '估算中…' : '—'}</span>
                      )}
                    </div>
                    {estimate && (
                      <div className="estimate-sub">
                        区间 {formatBytes(estimate.lowBytes)} – {formatBytes(estimate.highBytes)}
                        <span className="estimate-sep">·</span>
                        {estimate.method === 'target'
                          ? '按目标体积两遍编码'
                          : `视频 ${Math.max(1, Math.round(estimate.videoKbps))} kbps · 音频 ${Math.round(estimate.audioKbps)} kbps`}
                      </div>
                    )}
                    {estimate?.note && <div className="estimate-note">{estimate.note}</div>}
                  </div>
                )}
              </section>
            </div>
          </div>
        </div>
      </main>

      <footer className="footer">
        <span>H.265 / AV1 · CRF 恒定质量 · 试压 + 画质评分 · {osName}</span>
        <span className="shortcut-hint">{`${modLabel}O 添加 · ${modLabel}↩ 开始 · Esc 取消`}</span>
        <span>文件全程在本机处理</span>
      </footer>

      {showHistory && (
        <div className="modal-mask" onClick={() => setShowHistory(false)}>
          <div className="modal" onClick={(ev) => ev.stopPropagation()}>
            <div className="modal-head">
              <h3 className="section-title">压缩历史 <span className="count">{history.length}</span></h3>
              <div className="head-actions">
                {history.length > 0 && <button className="btn-mini" onClick={() => void handleClearHistory()}>清空</button>}
                <button className="btn-mini" onClick={() => setShowHistory(false)}>{modLabel}W 关闭</button>
              </div>
            </div>
            <div className="modal-body">
              {history.length === 0 ? (
                <div className="modal-empty">还没有压缩记录，压完一个文件就会出现在这里。</div>
              ) : (
                history.map((e) => {
                  const isAv1 = e.codec === 'av1'
                  const grew = e.ratio >= 1
                  return (
                    <div className="hrow" key={e.id}>
                      <div className="hrow-main">
                        <div className="hname" title={e.outputPath || e.inputPath}>{e.name}</div>
                        <div className="hmeta">
                          <span>{isAv1 ? 'AV1' : 'H.265'}</span>
                          <span>{e.targetSizeMB > 0 ? `目标 ${formatBytes(e.targetSizeMB * 1024 * 1024)}` : `CRF ${e.crf}`}</span>
                          <span>{e.preset}</span>
                          <span>{e.hardware ? '硬件' : 'CPU'}</span>
                          <span>{formatWhen(e.finishedAt)}</span>
                        </div>
                        <div className="hsize">
                          {formatBytes(e.inputBytes)} → {formatBytes(e.outputBytes)}
                          <b className={grew ? 'grew' : ''}>
                            {grew ? `大 ${((e.ratio - 1) * 100).toFixed(0)}%` : `省 ${((1 - e.ratio) * 100).toFixed(0)}%`}
                          </b>
                          {e.qualityLabel ? <span className="hquality"> · {e.qualityLabel}</span> : null}
                          <span className="htime"> · {formatDuration(e.elapsedSec)}</span>
                        </div>
                      </div>
                      <div className="hrow-actions">
                        <button className="btn-mini" onClick={() => void handleReplay(e)} title="用这套参数把文件加回队列">再压一次</button>
                        <button className="btn-mini danger" onClick={() => void handleDeleteHistory(e.id)} title="删除这条记录">×</button>
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          </div>
        </div>
      )}

      {showFFmpeg && (
        <div className="modal-mask" onClick={() => { if (!installing) setShowFFmpeg(false) }}>
          <div className="modal ffmpeg-modal" onClick={(ev) => ev.stopPropagation()}>
            <div className="modal-head">
              <h3 className="section-title">需要 FFmpeg</h3>
              {!installing && <button className="btn-mini" onClick={() => setShowFFmpeg(false)}>关闭</button>}
            </div>
            <div className="modal-body">
              <p className="ff-note">
                压缩依赖 FFmpeg（ffmpeg + ffprobe 两个程序）。可以自动下载一份存到本机，也可以指定你已经装好的位置。
              </p>
              {installing ? (
                <div className="ff-progress">
                  <div className="qtrack"><div className="qfill" style={{ width: `${Math.max(2, installPct)}%` }} /></div>
                  <div className="hint-line">
                    正在下载 ffmpeg / ffprobe… {installPct > 0 ? `${installPct.toFixed(0)}%` : '连接中'}
                    （约 20–30MB，网速慢时一两分钟）
                  </div>
                </div>
              ) : (
                <div className="ff-actions">
                  <button className="btn-primary" onClick={() => void handleInstallFFmpeg()}>自动下载安装</button>
                  <button className="btn-mini" onClick={() => void handlePickFFmpeg()}>选择已安装的文件夹</button>
                  <button className="btn-mini" onClick={() => { OpenFFmpegPage().catch(() => undefined) }}>打开下载页</button>
                </div>
              )}
              {installErr && <div className="global-error ff-error">{installErr}</div>}
              <div className="hint-line">
                自动下载失败时：macOS 可 <b>brew install ffmpeg</b>，Windows 解压官方包后选到它的 bin 目录即可。
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default App
