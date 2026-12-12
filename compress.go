package main

import (
	"bufio"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
)

// CompressOptions 是前端提交的压缩参数。
type CompressOptions struct {
	InputPath    string  `json:"inputPath"`
	OutputPath   string  `json:"outputPath"`   // 留空则自动生成
	Codec        string  `json:"codec"`        // h265 | av1
	CRF          int     `json:"crf"`          // h265: 18-30；av1: 28-40（不同刻度，前端负责映射）
	Preset       string  `json:"preset"`       // h265: ultrafast..veryslow；av1: 0-13（数字越大越快）
	AudioMode    string  `json:"audioMode"`    // copy | aac | none
	Hardware     bool    `json:"hardware"`     // 仅 h265 有效
	HWEncoder    string  `json:"hwEncoder"`    // videotoolbox | qsv | nvenc | amf
	KeepStreams  []int   `json:"keepStreams"`  // 要保留的流 index；nil/空 = 全部保留
	TargetSizeMB float64 `json:"targetSizeMB"` // >0 时启用两遍编码锁定体积
}

// CompressProgress 通过 "compress:progress" 事件推送。
type CompressProgress struct {
	TaskID       string  `json:"taskId"`
	Percent      float64 `json:"percent"`
	Pass         int     `json:"pass"`
	Stage        string  `json:"stage"`
	FPS          float64 `json:"fps"`
	Speed        string  `json:"speed"`
	Bitrate      string  `json:"bitrate"`
	OutTimeSec   float64 `json:"outTimeSec"`
	ElapsedSec   float64 `json:"elapsedSec"`
	RemainingSec float64 `json:"remainingSec"`
}

// CompressResult 通过 "compress:done" 事件推送。
type CompressResult struct {
	TaskID      string       `json:"taskId"`
	OutputPath  string       `json:"outputPath"`
	InputBytes  int64        `json:"inputBytes"`
	OutputBytes int64        `json:"outputBytes"`
	Ratio       float64      `json:"ratio"` // output/input，越小压得越狠
	DurationSec float64      `json:"durationSec"`
	Quality     QualityScore `json:"quality"` // 抽样画质评分
}

// TrialRequest 是片段试压参数。
type TrialRequest struct {
	Options     CompressOptions `json:"options"`
	StartSec    float64         `json:"startSec"`    // <=0 时自动取全片 1/3 处
	DurationSec float64         `json:"durationSec"` // <=0 时默认 20 秒
}

// TrialResult 是试压结果，同步返回。
type TrialResult struct {
	OutputBytes   int64        `json:"outputBytes"`
	OriginalBytes int64        `json:"originalBytes"` // 同片段原片大小（按码率估算）
	EstimatedMB   float64      `json:"estimatedMB"`   // 按当前码率推算的全片体积
	Quality       QualityScore `json:"quality"`
	OutputPath    string       `json:"outputPath"`
	DurationSec   float64      `json:"durationSec"` // 试压耗时
}

// CompressError 通过 "compress:error" 事件推送。
type CompressError struct {
	TaskID  string `json:"taskId"`
	Message string `json:"message"`
}

// CompressCancelled 通过 "compress:cancelled" 事件推送。
type CompressCancelled struct {
	TaskID string `json:"taskId"`
}

type compressTask struct {
	cancel context.CancelFunc
}

// CompressService 管理压缩任务。
type CompressService struct {
	app   *application.App
	mu    sync.Mutex
	tasks map[string]*compressTask
	// reserved 记录已被任务占用的输出路径，防止并发任务生成同名文件互相覆盖
	reserved map[string]bool
	// histMu 保护 history.json 的读写，与任务调度锁分开避免相互等待
	histMu sync.Mutex
	seq    int
}

// ServiceStartup 由 Wails 在应用就绪后调用，拿到 app 实例用于推送事件。
func (s *CompressService) ServiceStartup(ctx context.Context, options application.ServiceOptions) error {
	s.app = application.Get()
	// 启动即定位 ffmpeg：内置目录 → 用户指定 → 用户目录 → 常见安装位置 → PATH
	resolveFFmpeg()
	return nil
}

// PickInputFile 打开原生文件选择框，返回选中的视频路径；取消返回空字符串。
func (s *CompressService) PickInputFile() (string, error) {
	app := application.Get()
	path, err := app.Dialog.OpenFile().
		SetTitle("选择要压缩的视频").
		AddFilter("视频文件", "*.mp4;*.mov;*.mkv;*.avi;*.m4v;*.ts;*.flv;*.webm").
		AddFilter("所有文件", "*.*").
		PromptForSingleSelection()
	if err != nil {
		return "", err
	}
	return path, nil
}

// PickInputFiles 打开原生文件选择框，支持多选，返回选中的视频路径列表。
func (s *CompressService) PickInputFiles() ([]string, error) {
	app := application.Get()
	paths, err := app.Dialog.OpenFile().
		SetTitle("选择要压缩的视频（可多选）").
		AddFilter("视频文件", "*.mp4;*.mov;*.mkv;*.avi;*.m4v;*.ts;*.flv;*.webm").
		AddFilter("所有文件", "*.*").
		PromptForMultipleSelection()
	if err != nil {
		return nil, err
	}
	return paths, nil
}

// PickOutputFile 打开原生保存框，让用户指定输出路径。
func (s *CompressService) PickOutputFile(defaultName string) (string, error) {
	app := application.Get()
	path, err := app.Dialog.SaveFile().
		SetMessage("选择输出位置").
		SetFilename(defaultName).
		AddFilter("MP4 视频", "*.mp4").
		PromptForSingleSelection()
	if err != nil {
		return "", err
	}
	return path, nil
}

// DeleteOutput 删除本次压缩产出的文件（压缩后反而变大时，用它回收空间）。
// 只删单个文件，拒绝删除目录，避免误传路径时把文件夹清空。
func (s *CompressService) DeleteOutput(path string) error {
	if strings.TrimSpace(path) == "" {
		return fmt.Errorf("路径为空")
	}
	info, err := os.Stat(path)
	if err != nil {
		return fmt.Errorf("文件不存在或已被移动")
	}
	if info.IsDir() {
		return fmt.Errorf("目标是文件夹，已拒绝删除")
	}
	if err := os.Remove(path); err != nil {
		return fmt.Errorf("删除失败: %w", err)
	}
	return nil
}

// Probe 读取指定视频的媒体信息，供前端选择文件后展示。
func (s *CompressService) Probe(path string) (MediaInfo, error) {
	return Probe(path)
}

// CheckTools 检查 ffmpeg / ffprobe 是否可用。
func (s *CompressService) CheckTools() (string, error) {
	st := resolveFFmpeg()
	if !st.OK {
		if st.Hint != "" {
			return "", fmt.Errorf("%s", st.Hint)
		}
		return "", fmt.Errorf("找不到 ffmpeg / ffprobe，请先安装 FFmpeg")
	}
	return st.Version, nil
}

// CheckEncoders 返回本机 ffmpeg 可用的视频编码器，供前端决定哪些档位可点。
func (s *CompressService) CheckEncoders() ([]string, error) {
	out, err := exec.Command(ffmpegPath(), "-hide_banner", "-encoders").Output()
	if err != nil {
		return nil, fmt.Errorf("读取 ffmpeg 编码器失败: %w", err)
	}
	text := string(out)
	available := []string{}
	if strings.Contains(text, "libx265") || strings.Contains(text, "hevc_videotoolbox") {
		available = append(available, "h265")
	}
	if strings.Contains(text, "libsvtav1") || strings.Contains(text, "libaom-av1") {
		available = append(available, "av1")
	}
	return available, nil
}

// StartCompress 启动压缩任务，立即返回 taskId；进度/完成/失败通过事件推送。
func (s *CompressService) StartCompress(opts CompressOptions) (string, error) {
	if opts.InputPath == "" {
		return "", fmt.Errorf("请先选择输入文件")
	}
	if _, err := os.Stat(opts.InputPath); err != nil {
		return "", fmt.Errorf("输入文件不存在: %w", err)
	}
	if opts.Codec != "av1" {
		opts.Codec = "h265"
	}
	if opts.CRF < 0 || opts.CRF > 63 {
		opts.CRF = 24
	}
	if opts.Preset == "" {
		if opts.Codec == "av1" {
			opts.Preset = "6" // SVT-AV1 默认档：速度与体积均衡
		} else {
			opts.Preset = "medium"
		}
	}
	if opts.AudioMode == "" {
		opts.AudioMode = "copy"
	}
	// VideoToolbox 没有 AV1 编码器，AV1 下忽略硬件开关避免命令报错。
	if opts.Codec == "av1" {
		opts.Hardware = false
	}

	info, err := Probe(opts.InputPath)
	if err != nil {
		return "", err
	}
	// 统一成绝对路径，autoOutputPath 生成的路径才是稳定、可比较的
	if abs, absErr := filepath.Abs(opts.InputPath); absErr == nil {
		opts.InputPath = abs
	}
	if opts.OutputPath != "" {
		if filepath.Ext(opts.OutputPath) == "" {
			opts.OutputPath += ".mp4"
		}
		if abs, absErr := filepath.Abs(opts.OutputPath); absErr == nil {
			opts.OutputPath = abs
		}
		if samePath(opts.InputPath, opts.OutputPath) {
			return "", fmt.Errorf("输出路径不能与输入文件相同")
		}
		if err := os.MkdirAll(filepath.Dir(opts.OutputPath), 0755); err != nil {
			return "", fmt.Errorf("创建输出目录失败: %w", err)
		}
	}

	s.mu.Lock()
	if s.reserved == nil {
		s.reserved = map[string]bool{}
	}
	// 没指定输出时在锁内取名并登记，避免并发任务抢到同一个文件名
	if opts.OutputPath == "" {
		opts.OutputPath = autoOutputPath(opts.InputPath, opts.Codec, func(p string) bool {
			return s.reserved[p]
		})
		s.reserved[opts.OutputPath] = true
	}
	s.seq++
	taskID := fmt.Sprintf("task-%d", s.seq)
	ctx, cancel := context.WithCancel(context.Background())
	s.tasks[taskID] = &compressTask{cancel: cancel}
	s.mu.Unlock()

	go s.runTask(ctx, taskID, opts, info)
	return taskID, nil
}

// CancelCompress 取消指定任务。
func (s *CompressService) CancelCompress(taskID string) error {
	s.mu.Lock()
	task, ok := s.tasks[taskID]
	s.mu.Unlock()
	if !ok {
		return fmt.Errorf("任务不存在或已结束")
	}
	task.cancel()
	return nil
}

// TrialCompress 截取一小段按当前参数试压，同步返回体积与画质评分。
// 用途：全片压制前先用 20 秒确认参数，避免白等一小时。
func (s *CompressService) TrialCompress(req TrialRequest) (TrialResult, error) {
	var result TrialResult
	if req.Options.InputPath == "" {
		return result, fmt.Errorf("请先选择输入文件")
	}
	opts := req.Options
	if opts.Codec != "av1" {
		opts.Codec = "h265"
	}
	if opts.CRF < 0 || opts.CRF > 63 {
		opts.CRF = 24
	}
	if opts.Preset == "" {
		if opts.Codec == "av1" {
			opts.Preset = "6"
		} else {
			opts.Preset = "medium"
		}
	}
	if opts.AudioMode == "" {
		opts.AudioMode = "copy"
	}
	if opts.Codec == "av1" {
		opts.Hardware = false
	}
	// 试压永远用 CRF 单遍，忽略目标体积模式（短片段锁体积没有意义）。
	opts.TargetSizeMB = 0

	info, err := Probe(opts.InputPath)
	if err != nil {
		return result, err
	}
	start := req.StartSec
	if start <= 0 {
		start = info.DurationSec / 3
	}
	dur := req.DurationSec
	if dur <= 0 || dur > 30 {
		dur = 20
	}
	if start+dur > info.DurationSec {
		start = info.DurationSec - dur
	}
	if start < 0 {
		start = 0
	}

	tmp, err := os.CreateTemp("", "vc-trial-*.mp4")
	if err != nil {
		return result, fmt.Errorf("创建试压临时文件失败: %w", err)
	}
	tmpPath := tmp.Name()
	tmp.Close()
	os.Remove(tmpPath)
	defer os.Remove(tmpPath)

	opts.OutputPath = tmpPath
	args := buildTrialArgs(opts, start, dur)
	started := time.Now()
	cmd := exec.Command(ffmpegPath(), args...)
	var stderr strings.Builder
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if len(msg) > 500 {
			msg = msg[len(msg)-500:]
		}
		return result, fmt.Errorf("试压失败: %v\n%s", err, msg)
	}
	result.DurationSec = time.Since(started).Seconds()

	outInfo, err := os.Stat(tmpPath)
	if err != nil {
		return result, fmt.Errorf("读取试压结果失败: %w", err)
	}
	result.OutputBytes = outInfo.Size()
	// 原片段大小按全片平均码率估算，仅作对比参考。
	result.OriginalBytes = int64(info.BitrateKbps * 1000 * dur / 8)
	if info.DurationSec > 0 && dur > 0 {
		result.EstimatedMB = float64(outInfo.Size()) / dur * info.DurationSec / 1024 / 1024
	}

	// 输入从第 start 秒截取，输出片段从 0 开始。
	sample := dur
	if sample > 6 {
		sample = 6
	}
	result.Quality = measureQuality(opts.InputPath, tmpPath, start, 0, sample)
	return result, nil
}

// buildTrialArgs 在普通参数基础上加裁剪区间，输出走单文件而非 -progress 管道。
func buildTrialArgs(opts CompressOptions, start, dur float64) []string {
	args := []string{"-y", "-hide_banner", "-loglevel", "error", "-nostdin",
		"-ss", fmt.Sprintf("%.3f", start), "-t", fmt.Sprintf("%.3f", dur), "-i", opts.InputPath}
	args = append(args, videoArgs(opts, 0, 1, 1, "")...)
	args = append(args, streamArgs(opts)...)
	args = append(args, "-movflags", "+faststart", opts.OutputPath)
	return args
}

func (s *CompressService) runTask(ctx context.Context, taskID string, opts CompressOptions, info MediaInfo) {
	defer func() {
		s.mu.Lock()
		delete(s.tasks, taskID)
		delete(s.reserved, opts.OutputPath)
		s.mu.Unlock()
	}()

	started := time.Now()
	targetBitrate := 0.0
	if opts.TargetSizeMB > 0 {
		// 预留 2% 容器开销，音频按 128kbps 计
		audioKbps := 128.0
		if opts.AudioMode == "none" {
			audioKbps = 0
		}
		totalKbps := opts.TargetSizeMB * 8 * 1000 * 0.98 / info.DurationSec
		targetBitrate = totalKbps - audioKbps
		if targetBitrate < 100 {
			s.emitError(taskID, fmt.Errorf("目标体积过小，算出的视频码率低于 100kbps"))
			return
		}
	}

	passes := 1
	if targetBitrate > 0 && !opts.Hardware {
		passes = 2 // 硬件编码器不支持两遍编码
	}

	var passLog string
	if passes == 2 {
		f, err := os.CreateTemp("", "vc-pass-*")
		if err != nil {
			s.emitError(taskID, fmt.Errorf("创建两遍编码日志失败: %w", err))
			return
		}
		passLog = strings.TrimSuffix(f.Name(), filepath.Ext(f.Name()))
		f.Close()
		defer os.Remove(passLog + "-0.log")
	}

	for pass := 1; pass <= passes; pass++ {
		select {
		case <-ctx.Done():
			// 取消时删掉写了一半的输出，别在用户磁盘上留残骸
			removeQuiet(opts.OutputPath)
			s.app.Event.Emit("compress:cancelled", CompressCancelled{TaskID: taskID})
			return
		default:
		}

		args := buildFFmpegArgs(opts, info, targetBitrate, pass, passes, passLog)
		cmd := exec.CommandContext(ctx, ffmpegPath(), args...)
		stdout, err := cmd.StdoutPipe()
		if err != nil {
			s.emitError(taskID, fmt.Errorf("创建 ffmpeg 管道失败: %w", err))
			return
		}
		var stderr strings.Builder
		cmd.Stderr = &stderr

		if err := cmd.Start(); err != nil {
			s.emitError(taskID, fmt.Errorf("启动 ffmpeg 失败: %w", err))
			return
		}

		stage := "压缩中"
		if passes == 2 {
			if pass == 1 {
				stage = "第一遍分析"
			} else {
				stage = "第二遍压缩"
			}
		}

		scanErr := s.readProgress(ctx, stdout, taskID, pass, passes, stage, info.DurationSec, started)
		waitErr := cmd.Wait()

		if ctx.Err() != nil {
			removeQuiet(opts.OutputPath)
			s.app.Event.Emit("compress:cancelled", CompressCancelled{TaskID: taskID})
			return
		}
		if waitErr != nil {
			removeQuiet(opts.OutputPath)
			msg := strings.TrimSpace(stderr.String())
			if len(msg) > 600 {
				msg = msg[len(msg)-600:]
			}
			s.emitError(taskID, fmt.Errorf("ffmpeg 失败: %v\n%s", waitErr, msg))
			return
		}
		if scanErr != nil {
			// 进度管道断了不代表输出坏了，保留文件只报错
			s.emitError(taskID, scanErr)
			return
		}
	}

	outInfo, err := os.Stat(opts.OutputPath)
	if err != nil {
		s.emitError(taskID, fmt.Errorf("读取输出文件失败: %w", err))
		return
	}
	ratio := 0.0
	if info.SizeBytes > 0 {
		ratio = float64(outInfo.Size()) / float64(info.SizeBytes)
	}
	// 正式压缩后抽样评分：从原片 1/3 处取 6 秒，输出同位置。
	sampleStart := info.DurationSec / 3
	sample := 6.0
	if sampleStart+sample > info.DurationSec {
		sampleStart = info.DurationSec - sample
	}
	if sampleStart < 0 {
		sampleStart = 0
	}
	quality := measureQuality(opts.InputPath, opts.OutputPath, sampleStart, sampleStart, sample)
	elapsed := time.Since(started).Seconds()
	// 留一条历史：体积、画质、参数，方便回看与“按上次参数再压一次”
	_ = s.appendHistory(HistoryEntry{
		Name:         baseName(opts.InputPath),
		InputPath:    opts.InputPath,
		OutputPath:   opts.OutputPath,
		Codec:        opts.Codec,
		CRF:          opts.CRF,
		Preset:       opts.Preset,
		AudioMode:    opts.AudioMode,
		Hardware:     opts.Hardware,
		HWEncoder:    opts.HWEncoder,
		TargetSizeMB: opts.TargetSizeMB,
		InputBytes:   info.SizeBytes,
		OutputBytes:  outInfo.Size(),
		Ratio:        ratio,
		ElapsedSec:   elapsed,
		PSNR:         quality.PSNR,
		SSIM:         quality.SSIM,
		QualityLabel: quality.Label,
		FinishedAt:   time.Now(),
	})
	s.app.Event.Emit("compress:done", CompressResult{
		TaskID:      taskID,
		OutputPath:  opts.OutputPath,
		InputBytes:  info.SizeBytes,
		OutputBytes: outInfo.Size(),
		Ratio:       ratio,
		DurationSec: elapsed,
		Quality:     quality,
	})
}

func (s *CompressService) readProgress(ctx context.Context, r interface{ Read([]byte) (int, error) }, taskID string, pass, passes int, stage string, total float64, started time.Time) error {
	scanner := bufio.NewScanner(r)
	var outSec float64
	var speed, bitrate string
	var fps float64
	lastEmit := time.Time{}

	for scanner.Scan() {
		select {
		case <-ctx.Done():
			return nil
		default:
		}
		line := scanner.Text()
		idx := strings.IndexByte(line, '=')
		if idx < 0 {
			continue
		}
		key := line[:idx]
		val := strings.TrimSpace(line[idx+1:])
		switch key {
		case "out_time":
			outSec = parseDuration(val)
		case "speed":
			speed = val
		case "bitrate":
			bitrate = val
		case "fps":
			fps, _ = strconv.ParseFloat(val, 64)
		}
		if key != "progress" {
			continue
		}
		// ffmpeg 每个周期以 progress=continue / end 收尾
		pct := progressPercent(outSec, total, pass, passes)
		elapsed := time.Since(started).Seconds()
		remaining := 0.0
		if pct > 0.5 && pct < 100 {
			remaining = elapsed / pct * (100 - pct)
		}
		if time.Since(lastEmit) < 200*time.Millisecond && val != "end" {
			continue
		}
		lastEmit = time.Now()
		s.app.Event.Emit("compress:progress", CompressProgress{
			TaskID:       taskID,
			Percent:      pct,
			Pass:         pass,
			Stage:        stage,
			FPS:          fps,
			Speed:        speed,
			Bitrate:      bitrate,
			OutTimeSec:   outSec,
			ElapsedSec:   elapsed,
			RemainingSec: remaining,
		})
	}
	return scanner.Err()
}

func (s *CompressService) emitError(taskID string, err error) {
	s.app.Event.Emit("compress:error", CompressError{TaskID: taskID, Message: err.Error()})
}

// progressPercent 把单遍进度折算成整体进度：
// 两遍编码时第一遍代表 0-50%，第二遍接续到 100%，否则进度条会跑满再跳回 0。
func progressPercent(outSec, total float64, pass, passes int) float64 {
	if total <= 0 {
		return 0
	}
	one := outSec / total * 100
	if one > 100 {
		one = 100
	}
	if one < 0 {
		one = 0
	}
	if passes > 1 && pass > 0 {
		done := float64(pass-1) + one/100
		one = done / float64(passes) * 100
	}
	if one > 100 {
		one = 100
	}
	return one
}

// removeQuiet 删除文件，不存在或失败都不报错（用于清理半成品）。
func removeQuiet(path string) {
	if strings.TrimSpace(path) == "" {
		return
	}
	_ = os.Remove(path)
}

// videoArgs 只构造视频编码相关参数，试压与正式压缩共用。
func videoArgs(opts CompressOptions, targetKbps float64, pass, passes int, passLog string) []string {
	args := []string{}
	if opts.Codec == "av1" {
		// SVT-AV1：preset 是 0-13 的数字（越大越快），CRF 刻度与 x265 不同，由前端映射后传入。
		args = append(args, "-c:v", "libsvtav1", "-preset", opts.Preset)
		if targetKbps > 0 {
			// 两遍编码：用 -b:v 锁定码率，不能再带 -crf，否则冲突。
			args = append(args, "-b:v", fmt.Sprintf("%.0fk", targetKbps))
			args = append(args, "-pass", fmt.Sprintf("%d", pass), "-passlogfile", passLog)
		} else {
			args = append(args, "-crf", fmt.Sprintf("%d", opts.CRF))
		}
	} else if opts.Hardware {
		// 硬件编码器按平台抽象：不同厂商的质量刻度完全不同。
		encoder := "hevc_videotoolbox"
		switch opts.HWEncoder {
		case "qsv":
			encoder = "hevc_qsv"
		case "nvenc":
			encoder = "hevc_nvenc"
		case "amf":
			encoder = "hevc_amf"
		}
		args = append(args, "-c:v", encoder)
		args = append(args, hwQualityArgs(opts.HWEncoder, opts.CRF)...)
		args = append(args, "-tag:v", "hvc1")
	} else {
		args = append(args, "-c:v", "libx265", "-preset", opts.Preset, "-tag:v", "hvc1")
		if targetKbps > 0 {
			args = append(args, "-b:v", fmt.Sprintf("%.0fk", targetKbps))
			args = append(args, "-pass", fmt.Sprintf("%d", pass), "-passlogfile", passLog)
		} else {
			args = append(args, "-crf", fmt.Sprintf("%d", opts.CRF), "-x265-params", "log-level=error")
		}
	}
	return args
}

// streamArgs 构造流选择与音频策略。
// KeepStreams 非空时按 index 精确选轨（含字幕），否则沿用简单音轨策略。
func streamArgs(opts CompressOptions) []string {
	args := []string{}
	if len(opts.KeepStreams) > 0 {
		for _, idx := range opts.KeepStreams {
			args = append(args, "-map", fmt.Sprintf("0:%d", idx))
		}
		// 字幕在 MP4 里需转 mov_text；原样 copy 的 ASS/SRT 无法进 MP4。
		args = append(args, "-c:s", "mov_text")
		switch opts.AudioMode {
		case "aac":
			args = append(args, "-c:a", "aac", "-b:a", "128k")
		default:
			args = append(args, "-c:a", "copy")
		}
		return args
	}
	switch opts.AudioMode {
	case "none":
		args = append(args, "-an")
	case "aac":
		args = append(args, "-c:a", "aac", "-b:a", "128k")
	default:
		args = append(args, "-c:a", "copy")
	}
	return args
}

func buildFFmpegArgs(opts CompressOptions, info MediaInfo, targetKbps float64, pass, passes int, passLog string) []string {
	args := []string{"-y", "-hide_banner", "-loglevel", "error", "-nostdin", "-i", opts.InputPath}
	args = append(args, videoArgs(opts, targetKbps, pass, passes, passLog)...)
	args = append(args, streamArgs(opts)...)
	args = append(args, "-movflags", "+faststart", "-progress", "pipe:1", "-nostats")
	if pass == 2 || passes == 1 {
		args = append(args, opts.OutputPath)
	} else {
		args = append(args, "-f", "null", "-")
	}
	return args
}

func parseDuration(s string) float64 {
	// HH:MM:SS.ss
	parts := strings.Split(s, ":")
	if len(parts) != 3 {
		return 0
	}
	h, _ := strconv.ParseFloat(parts[0], 64)
	m, _ := strconv.ParseFloat(parts[1], 64)
	sec, _ := strconv.ParseFloat(parts[2], 64)
	return h*3600 + m*60 + sec
}

// autoOutputPath 生成输出路径：_h265 / _av1 后缀，重名时加 _2、_3…
// taken 用于排除“已生成但还没落盘”的路径（并发任务），可为 nil。
func autoOutputPath(input, codec string, taken func(string) bool) string {
	dir := filepath.Dir(input)
	ext := filepath.Ext(input)
	base := strings.TrimSuffix(filepath.Base(input), ext)
	tag := "_h265"
	if codec == "av1" {
		tag = "_av1"
	}
	usable := func(p string) bool {
		if _, err := os.Stat(p); err == nil {
			return false
		}
		if taken != nil && taken(p) {
			return false
		}
		return true
	}
	out := filepath.Join(dir, base+tag+".mp4")
	if usable(out) {
		return out
	}
	for i := 2; i < 100; i++ {
		out = filepath.Join(dir, fmt.Sprintf("%s%s_%d.mp4", base, tag, i))
		if usable(out) {
			return out
		}
	}
	return filepath.Join(dir, fmt.Sprintf("%s%s_%d.mp4", base, tag, time.Now().Unix()))
}

func samePath(a, b string) bool {
	aa, err1 := filepath.Abs(a)
	bb, err2 := filepath.Abs(b)
	if err1 != nil || err2 != nil {
		return a == b
	}
	return aa == bb
}

func baseName(path string) string {
	return filepath.Base(path)
}
