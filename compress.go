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
	Hardware     bool    `json:"hardware"`     // 仅 h265 有效：hevc_videotoolbox（macOS）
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
	TaskID       string  `json:"taskId"`
	OutputPath   string  `json:"outputPath"`
	InputBytes   int64   `json:"inputBytes"`
	OutputBytes  int64   `json:"outputBytes"`
	Ratio        float64 `json:"ratio"` // output/input，越小压得越狠
	DurationSec  float64 `json:"durationSec"`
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
	seq   int
}

// ServiceStartup 由 Wails 在应用就绪后调用，拿到 app 实例用于推送事件。
func (s *CompressService) ServiceStartup(ctx context.Context, options application.ServiceOptions) error {
	s.app = application.Get()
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

// Probe 读取指定视频的媒体信息，供前端选择文件后展示。
func (s *CompressService) Probe(path string) (MediaInfo, error) {
	return Probe(path)
}

// CheckTools 检查 ffmpeg / ffprobe 是否可用。
func (s *CompressService) CheckTools() (string, error) {
	for _, tool := range []string{"ffmpeg", "ffprobe"} {
		if _, err := exec.LookPath(tool); err != nil {
			return "", fmt.Errorf("找不到 %s，请先安装 FFmpeg 并加入 PATH", tool)
		}
	}
	out, err := exec.Command("ffmpeg", "-version").Output()
	if err != nil {
		return "", fmt.Errorf("执行 ffmpeg 失败: %w", err)
	}
	lines := strings.Split(string(out), "\n")
	ver := "unknown"
	if len(lines) > 0 {
		ver = strings.Fields(lines[0])[2]
	}
	return ver, nil
}

// CheckEncoders 返回本机 ffmpeg 可用的视频编码器，供前端决定哪些档位可点。
func (s *CompressService) CheckEncoders() ([]string, error) {
	out, err := exec.Command("ffmpeg", "-hide_banner", "-encoders").Output()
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
	if opts.OutputPath == "" {
		opts.OutputPath = autoOutputPath(opts.InputPath, opts.Codec)
	} else if filepath.Ext(opts.OutputPath) == "" {
		opts.OutputPath += ".mp4"
	}
	if abs, err := filepath.Abs(opts.OutputPath); err == nil {
		opts.OutputPath = abs
	}
	if samePath(opts.InputPath, opts.OutputPath) {
		return "", fmt.Errorf("输出路径不能与输入文件相同")
	}
	if err := os.MkdirAll(filepath.Dir(opts.OutputPath), 0755); err != nil {
		return "", fmt.Errorf("创建输出目录失败: %w", err)
	}

	s.mu.Lock()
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

func (s *CompressService) runTask(ctx context.Context, taskID string, opts CompressOptions, info MediaInfo) {
	defer func() {
		s.mu.Lock()
		delete(s.tasks, taskID)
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
			s.app.Event.Emit("compress:cancelled", CompressCancelled{TaskID: taskID})
			return
		default:
		}

		args := buildFFmpegArgs(opts, info, targetBitrate, pass, passes, passLog)
		cmd := exec.CommandContext(ctx, "ffmpeg", args...)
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

		scanErr := s.readProgress(ctx, stdout, taskID, pass, stage, info.DurationSec, started)
		waitErr := cmd.Wait()

		if ctx.Err() != nil {
			s.app.Event.Emit("compress:cancelled", CompressCancelled{TaskID: taskID})
			return
		}
		if waitErr != nil {
			msg := strings.TrimSpace(stderr.String())
			if len(msg) > 600 {
				msg = msg[len(msg)-600:]
			}
			s.emitError(taskID, fmt.Errorf("ffmpeg 失败: %v\n%s", waitErr, msg))
			return
		}
		if scanErr != nil {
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
	s.app.Event.Emit("compress:done", CompressResult{
		TaskID:      taskID,
		OutputPath:  opts.OutputPath,
		InputBytes:  info.SizeBytes,
		OutputBytes: outInfo.Size(),
		Ratio:       ratio,
		DurationSec: time.Since(started).Seconds(),
	})
}

func (s *CompressService) readProgress(ctx context.Context, r interface{ Read([]byte) (int, error) }, taskID string, pass int, stage string, total float64, started time.Time) error {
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
		pct := 0.0
		if total > 0 {
			pct = outSec / total * 100
			if pct > 100 {
				pct = 100
			}
		}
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

func buildFFmpegArgs(opts CompressOptions, info MediaInfo, targetKbps float64, pass, passes int, passLog string) []string {
	args := []string{"-y", "-hide_banner", "-loglevel", "error", "-nostdin", "-i", opts.InputPath}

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
		// VideoToolbox 用 -q:v 控制质量，范围 1-100，越大越好
		q := 100 - opts.CRF
		if q < 1 {
			q = 1
		}
		if q > 100 {
			q = 100
		}
		args = append(args, "-c:v", "hevc_videotoolbox", "-q:v", fmt.Sprintf("%d", q), "-tag:v", "hvc1")
	} else {
		args = append(args, "-c:v", "libx265", "-preset", opts.Preset, "-tag:v", "hvc1")
		if targetKbps > 0 {
			args = append(args, "-b:v", fmt.Sprintf("%.0fk", targetKbps))
			args = append(args, "-pass", fmt.Sprintf("%d", pass), "-passlogfile", passLog)
		} else {
			args = append(args, "-crf", fmt.Sprintf("%d", opts.CRF), "-x265-params", "log-level=error")
		}
	}

	switch opts.AudioMode {
	case "none":
		args = append(args, "-an")
	case "aac":
		args = append(args, "-c:a", "aac", "-b:a", "128k")
	default:
		args = append(args, "-c:a", "copy")
	}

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

func autoOutputPath(input, codec string) string {
	dir := filepath.Dir(input)
	ext := filepath.Ext(input)
	base := strings.TrimSuffix(filepath.Base(input), ext)
	tag := "_h265"
	if codec == "av1" {
		tag = "_av1"
	}
	out := filepath.Join(dir, base+tag+".mp4")
	if _, err := os.Stat(out); os.IsNotExist(err) {
		return out
	}
	for i := 1; i < 100; i++ {
		out = filepath.Join(dir, fmt.Sprintf("%s%s_%d.mp4", base, tag, i))
		if _, err := os.Stat(out); os.IsNotExist(err) {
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
