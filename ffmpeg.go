package main

import (
	"compress/gzip"
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
)

// ffmpegReleaseTag 是 ffmpeg-static 的预编译版本（含 libx265 / libsvtav1 / VideoToolbox）。
const ffmpegReleaseTag = "b6.1.1"

var (
	binMu      sync.RWMutex
	ffmpegBin  = "ffmpeg"
	ffprobeBin = "ffprobe"
	binSource  = "path" // path | managed | bundled | env | detected | custom
	binDir     = ""
)

// FFmpegProgress 通过 "ffmpeg:progress" 推送下载与解压进度。
type FFmpegProgress struct {
	Stage    string  `json:"stage"` // download | extract | verify
	Binary   string  `json:"binary"`
	Percent  float64 `json:"percent"`
	Received int64   `json:"received"`
	Total    int64   `json:"total"`
}

// FFmpegStatus 描述当前 FFmpeg 的可用状态，供前端展示与引导。
type FFmpegStatus struct {
	OK          bool   `json:"ok"`
	Version     string `json:"version"`
	Dir         string `json:"dir"`
	Source      string `json:"source"`
	Platform    string `json:"platform"`
	CanDownload bool   `json:"canDownload"`
	Tag         string `json:"tag"`
	Hint        string `json:"hint"`
}

func ffmpegPath() string {
	binMu.RLock()
	defer binMu.RUnlock()
	return ffmpegBin
}

func ffprobePath() string {
	binMu.RLock()
	defer binMu.RUnlock()
	return ffprobeBin
}

func setBins(ffmpeg, ffprobe, source, dir string) {
	binMu.Lock()
	defer binMu.Unlock()
	ffmpegBin = ffmpeg
	ffprobeBin = ffprobe
	binSource = source
	binDir = dir
}

func exeName(base string) string {
	if runtime.GOOS == "windows" {
		return base + ".exe"
	}
	return base
}

// configRoot 返回应用配置目录（测试时可用 VC_CONFIG_DIR 指到临时目录）。
func configRoot() (string, error) {
	if dir := os.Getenv("VC_CONFIG_DIR"); dir != "" {
		return dir, nil
	}
	return os.UserConfigDir()
}

// managedBinDir 是应用自己管理的目录，自动下载的二进制落在这里。
func managedBinDir() (string, error) {
	dir, err := configRoot()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "video-compress", "bin"), nil
}

// savedFFmpegDir 读取用户上次手动指定的 ffmpeg 目录。
func savedFFmpegDir() string {
	dir, err := configRoot()
	if err != nil {
		return ""
	}
	data, err := os.ReadFile(filepath.Join(dir, "video-compress", "ffmpeg_dir.txt"))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

func saveFFmpegDir(dir string) {
	base, err := configRoot()
	if err != nil {
		return
	}
	root := filepath.Join(base, "video-compress")
	if err := os.MkdirAll(root, 0o755); err != nil {
		return
	}
	_ = os.WriteFile(filepath.Join(root, "ffmpeg_dir.txt"), []byte(dir), 0o644)
}

func isExecutableFile(path string) bool {
	st, err := os.Stat(path)
	if err != nil || st.IsDir() {
		return false
	}
	if runtime.GOOS == "windows" {
		return true
	}
	return st.Mode()&0o111 != 0
}

// candidateDirs 按优先级返回可能放着 ffmpeg/ffprobe 的目录。
func candidateDirs() []string {
	dirs := []string{}
	if d := strings.TrimSpace(os.Getenv("VC_FFMPEG_DIR")); d != "" {
		dirs = append(dirs, d)
	}
	// 用户手动指定过的目录（下载失败时的兜底）优先于自动下载目录
	if d := savedFFmpegDir(); d != "" {
		dirs = append(dirs, d)
	}
	if d, err := managedBinDir(); err == nil {
		dirs = append(dirs, d)
	}
	// 打包后放在可执行文件旁边或 .app 的 Resources 里
	if exe, err := os.Executable(); err == nil {
		if resolved, err := filepath.EvalSymlinks(exe); err == nil {
			exe = resolved
		}
		base := filepath.Dir(exe)
		dirs = append(dirs,
			filepath.Join(base, "ffmpeg"),
			filepath.Join(base, "..", "Resources", "ffmpeg"),
			base,
		)
	}
	// 常见安装位置：GUI 启动时 PATH 往往只有 /usr/bin，Homebrew 的目录不会自动带进来
	if runtime.GOOS == "darwin" {
		dirs = append(dirs, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin")
	}
	if runtime.GOOS == "linux" {
		dirs = append(dirs, "/usr/local/bin", "/usr/bin", "/snap/bin")
	}
	if runtime.GOOS == "windows" {
		dirs = append(dirs,
			`C:\ffmpeg\bin`,
			`C:\Program Files\ffmpeg\bin`,
			filepath.Join(os.Getenv("LOCALAPPDATA"), "Microsoft", "WinGet", "Links"),
		)
	}
	return dirs
}

func sourceForDir(dir string) string {
	if env := strings.TrimSpace(os.Getenv("VC_FFMPEG_DIR")); env != "" {
		if samePath(env, dir) {
			return "env"
		}
	}
	if managed, err := managedBinDir(); err == nil && samePath(managed, dir) {
		return "managed"
	}
	return "detected"
}

// resolveFFmpeg 定位 ffmpeg/ffprobe：内置目录 → 用户目录 → 常见路径 → PATH。
func resolveFFmpeg() FFmpegStatus {
	for _, dir := range candidateDirs() {
		f := filepath.Join(dir, exeName("ffmpeg"))
		p := filepath.Join(dir, exeName("ffprobe"))
		if isExecutableFile(f) && isExecutableFile(p) {
			setBins(f, p, sourceForDir(dir), dir)
			return currentStatus()
		}
	}
	if f, err := exec.LookPath("ffmpeg"); err == nil {
		if p, err := exec.LookPath("ffprobe"); err == nil {
			setBins(f, p, "path", filepath.Dir(f))
			return currentStatus()
		}
	}
	// 都没找到：保持默认命名，让后续命令给出可读的失败
	setBins("ffmpeg", "ffprobe", "", "")
	st := currentStatus()
	st.Hint = "没有找到 FFmpeg，可以自动下载，或指定已安装的位置"
	return st
}

// ffmpegVersion 执行 -version 取版本号。
func ffmpegVersion() (string, error) {
	out, err := exec.Command(ffmpegPath(), "-version").Output()
	if err != nil {
		return "", fmt.Errorf("执行 ffmpeg 失败: %w", err)
	}
	lines := strings.Split(string(out), "\n")
	if len(lines) == 0 {
		return "unknown", nil
	}
	fields := strings.Fields(lines[0])
	if len(fields) < 3 {
		return "unknown", nil
	}
	return fields[2], nil
}

func currentStatus() FFmpegStatus {
	st := FFmpegStatus{
		Dir:         binDir,
		Source:      binSource,
		Platform:    runtime.GOOS + "-" + runtime.GOARCH,
		CanDownload: downloadKey() != "",
		Tag:         ffmpegReleaseTag,
	}
	if _, err := os.Stat(ffmpegPath()); err != nil && ffmpegPath() == "ffmpeg" {
		return st // 没找到任何可用的二进制
	}
	ver, err := ffmpegVersion()
	if err != nil {
		st.Hint = err.Error()
		return st
	}
	st.OK = true
	st.Version = ver
	return st
}

// FFmpegStatus 返回当前状态，供界面展示与引导安装。
func (s *CompressService) FFmpegStatus() FFmpegStatus {
	return currentStatus()
}

// downloadKey 把当前平台映射成 ffmpeg-static 的资源后缀。
func downloadKey() string {
	switch runtime.GOOS + "/" + runtime.GOARCH {
	case "darwin/arm64":
		return "darwin-arm64"
	case "darwin/amd64":
		return "darwin-x64"
	case "windows/amd64":
		return "win32-x64"
	case "linux/amd64":
		return "linux-x64"
	case "linux/arm64":
		return "linux-arm64"
	case "linux/arm":
		return "linux-arm"
	case "linux/386":
		return "linux-ia32"
	}
	return ""
}

func downloadURL(binary string) (string, error) {
	key := downloadKey()
	if key == "" {
		return "", fmt.Errorf("当前平台（%s/%s）暂不支持自动下载，请手动安装", runtime.GOOS, runtime.GOARCH)
	}
	return fmt.Sprintf("https://github.com/eugeneware/ffmpeg-static/releases/download/%s/%s-%s.gz",
		ffmpegReleaseTag, binary, key), nil
}

// downloadGz 下载 .gz 并解压到 target，过程中推送进度事件。
func (s *CompressService) downloadGz(ctx context.Context, url, binary, target string, idx, total int) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	client := &http.Client{Timeout: 0}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("连接下载服务器失败: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("下载失败（HTTP %d）", resp.StatusCode)
	}

	gz, err := gzip.NewReader(resp.Body)
	if err != nil {
		return fmt.Errorf("压缩包损坏: %w", err)
	}
	defer gz.Close()

	part := target + ".part"
	out, err := os.Create(part)
	if err != nil {
		return fmt.Errorf("写入文件失败: %w", err)
	}

	size := resp.ContentLength
	buf := make([]byte, 512*1024)
	var written int64
	last := time.Now()
	for {
		n, readErr := gz.Read(buf)
		if n > 0 {
			if _, err := out.Write(buf[:n]); err != nil {
				out.Close()
				os.Remove(part)
				return fmt.Errorf("写入文件失败: %w", err)
			}
			written += int64(n)
			if time.Since(last) > 150*time.Millisecond {
				last = time.Now()
				s.emitFFmpegProgress(binary, idx, total, written, size)
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			out.Close()
			os.Remove(part)
			return fmt.Errorf("下载中断: %w", readErr)
		}
	}
	if err := out.Close(); err != nil {
		os.Remove(part)
		return err
	}
	if err := os.Rename(part, target); err != nil {
		os.Remove(part)
		return err
	}
	if runtime.GOOS != "windows" {
		_ = os.Chmod(target, 0o755)
	}
	s.emitFFmpegProgress(binary, total, total, written, size)
	return nil
}

func (s *CompressService) emitFFmpegProgress(binary string, idx, total int, received, size int64) {
	if s.app == nil {
		return
	}
	pct := 0.0
	if size > 0 {
		pct = float64(received) / float64(size)
	}
	overall := (float64(idx-1) + pct) / float64(total) * 100
	s.app.Event.Emit("ffmpeg:progress", FFmpegProgress{
		Stage: "download", Binary: binary, Percent: overall, Received: received, Total: size,
	})
}

// InstallFFmpeg 下载并安装 ffmpeg / ffprobe 到用户目录，装完立即生效。
func (s *CompressService) InstallFFmpeg() (FFmpegStatus, error) {
	dir, err := managedBinDir()
	if err != nil {
		return currentStatus(), fmt.Errorf("无法定位用户目录: %w", err)
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return currentStatus(), fmt.Errorf("创建目录失败: %w", err)
	}

	binaries := []string{"ffmpeg", "ffprobe"}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Minute)
	defer cancel()
	for i, name := range binaries {
		url, err := downloadURL(name)
		if err != nil {
			return currentStatus(), err
		}
		target := filepath.Join(dir, exeName(name))
		if err := s.downloadGz(ctx, url, name, target, i+1, len(binaries)); err != nil {
			return currentStatus(), fmt.Errorf("%s 安装失败: %w", name, err)
		}
	}

	st := resolveFFmpeg()
	if !st.OK {
		return st, fmt.Errorf("下载完成但无法运行，可能是系统拦截了未签名程序")
	}
	return st, nil
}

// PickFFmpegDir 让用户手动指定 ffmpeg 所在目录（下载失败时的兜底）。
func (s *CompressService) PickFFmpegDir() (FFmpegStatus, error) {
	app := application.Get()
	dir, err := app.Dialog.OpenFile().
		SetTitle("选择包含 ffmpeg 的文件夹").
		CanChooseDirectories(true).
		CanChooseFiles(false).
		PromptForSingleSelection()
	if err != nil {
		return currentStatus(), err
	}
	if strings.TrimSpace(dir) == "" {
		return currentStatus(), nil // 用户取消
	}
	return s.UseFFmpegDir(dir)
}

// UseFFmpegDir 校验并启用指定目录下的 ffmpeg/ffprobe。
func (s *CompressService) UseFFmpegDir(dir string) (FFmpegStatus, error) {
	dir = strings.TrimSpace(dir)
	if dir == "" {
		return currentStatus(), fmt.Errorf("目录为空")
	}
	f := filepath.Join(dir, exeName("ffmpeg"))
	p := filepath.Join(dir, exeName("ffprobe"))
	if !isExecutableFile(f) || !isExecutableFile(p) {
		// 用户可能选到了含 bin/ 子目录的 ffmpeg 解压包
		f = filepath.Join(dir, "bin", exeName("ffmpeg"))
		p = filepath.Join(dir, "bin", exeName("ffprobe"))
		if !isExecutableFile(f) || !isExecutableFile(p) {
			return currentStatus(), fmt.Errorf("该目录下没有同时找到 ffmpeg 和 ffprobe")
		}
		dir = filepath.Join(dir, "bin")
	}
	if runtime.GOOS != "windows" {
		_ = os.Chmod(f, 0o755)
		_ = os.Chmod(p, 0o755)
	}
	setBins(f, p, "custom", dir)
	saveFFmpegDir(dir)
	st := currentStatus()
	if !st.OK {
		return st, fmt.Errorf("这个 ffmpeg 无法运行: %s", st.Hint)
	}
	return st, nil
}

// OpenFFmpegPage 在系统浏览器打开 FFmpeg 下载页，作为自动下载失败时的兜底。
func (s *CompressService) OpenFFmpegPage() error {
	const page = "https://ffmpeg.org/download.html"
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", page)
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", page)
	default:
		cmd = exec.Command("xdg-open", page)
	}
	return cmd.Start()
}
