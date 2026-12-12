package main

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestTrialCompress(t *testing.T) {
	if _, err := os.Stat(sampleVideo); err != nil {
		t.Skip("测试视频不存在，跳过")
	}
	svc := &CompressService{}
	res, err := svc.TrialCompress(TrialRequest{
		Options: CompressOptions{
			InputPath: sampleVideo, Codec: "h265", CRF: 28,
			Preset: "veryfast", AudioMode: "copy",
		},
		DurationSec: 4,
	})
	if err != nil {
		t.Fatalf("试压失败: %v", err)
	}
	if res.OutputBytes <= 0 {
		t.Error("试压输出为空")
	}
	if res.EstimatedMB <= 0 {
		t.Error("全片预估体积未计算")
	}
	if res.Quality.Label == "" {
		t.Error("画质评分缺失")
	}
	t.Logf("试压: 输出 %d B, 预估全片 %.2f MB, 耗时 %.2fs, PSNR %.1f, SSIM %.4f, %s",
		res.OutputBytes, res.EstimatedMB, res.DurationSec, res.Quality.PSNR, res.Quality.SSIM, res.Quality.Label)
	if _, err := os.Stat(res.OutputPath); !os.IsNotExist(err) {
		t.Error("试压临时文件未清理")
	}
}

func TestMeasureQuality(t *testing.T) {
	if _, err := os.Stat("/tmp/vc-test-media/out_h265_m24.mp4"); err != nil {
		t.Skip("压后样片不存在，跳过")
	}
	q := measureQuality(sampleVideo, "/tmp/vc-test-media/out_h265_m24.mp4", 0, 0, 6)
	if q.PSNR <= 0 || q.SSIM <= 0 {
		t.Errorf("评分无效: %+v", q)
	}
	t.Logf("画质: PSNR %.2f dB, SSIM %.4f, %s", q.PSNR, q.SSIM, q.Label)
}

func TestHWQualityArgs(t *testing.T) {
	for _, id := range []string{"videotoolbox", "qsv", "nvenc", "amf"} {
		args := hwQualityArgs(id, 24)
		if len(args) == 0 {
			t.Errorf("%s 无质量参数", id)
		}
		t.Logf("%s CRF24 -> %s", id, strings.Join(args, " "))
	}
}

func TestStreamArgsKeep(t *testing.T) {
	opts := CompressOptions{AudioMode: "copy", KeepStreams: []int{0, 2, 3}}
	joined := strings.Join(streamArgs(opts), " ")
	for _, want := range []string{"-map 0:0", "-map 0:2", "-map 0:3", "-c:s mov_text"} {
		if !strings.Contains(joined, want) {
			t.Errorf("缺少 %q: %s", want, joined)
		}
	}
	if strings.Contains(joined, "-an") {
		t.Error("选轨模式不应有 -an")
	}
}

func TestProbeStreams(t *testing.T) {
	if _, err := os.Stat(sampleVideo); err != nil {
		t.Skip("测试视频不存在，跳过")
	}
	info, err := Probe(sampleVideo)
	if err != nil {
		t.Fatal(err)
	}
	if len(info.Streams) < 2 {
		t.Errorf("流数量不足: %d", len(info.Streams))
	}
	for _, s := range info.Streams {
		t.Logf("流 %d: %s %s lang=%s ch=%d", s.Index, s.Type, s.Codec, s.Language, s.Channels)
	}
}

func TestDeleteOutput(t *testing.T) {
	svc := &CompressService{}
	dir := t.TempDir()

	f := dir + "/out.mp4"
	if err := os.WriteFile(f, []byte("x"), 0o644); err != nil {
		t.Fatalf("准备文件失败: %v", err)
	}
	if err := svc.DeleteOutput(f); err != nil {
		t.Fatalf("删除文件失败: %v", err)
	}
	if _, err := os.Stat(f); !os.IsNotExist(err) {
		t.Fatal("文件应当已被删除")
	}

	// 目录必须拒绝删除，避免误传路径把文件夹清空
	if err := svc.DeleteOutput(dir); err == nil {
		t.Fatal("目录不应被删除")
	}
	// 空路径直接报错
	if err := svc.DeleteOutput("  "); err == nil {
		t.Fatal("空路径应当报错")
	}
}

func TestHistoryRoundTrip(t *testing.T) {
	t.Setenv("VC_CONFIG_DIR", t.TempDir())
	svc := &CompressService{}

	if err := svc.appendHistory(HistoryEntry{Name: "a.mp4", Ratio: 0.5}); err != nil {
		t.Fatalf("写历史失败: %v", err)
	}
	if err := svc.appendHistory(HistoryEntry{Name: "b.mp4", Ratio: 1.2}); err != nil {
		t.Fatalf("写历史失败: %v", err)
	}

	list, err := svc.LoadHistory()
	if err != nil {
		t.Fatalf("读历史失败: %v", err)
	}
	if len(list) != 2 {
		t.Fatalf("应有 2 条记录，实际 %d", len(list))
	}
	if list[0].Name != "b.mp4" {
		t.Errorf("最新记录应在最前，实际 %s", list[0].Name)
	}
	if list[0].ID == "" {
		t.Error("记录应带 ID")
	}

	if err := svc.DeleteHistory(list[0].ID); err != nil {
		t.Fatalf("删除记录失败: %v", err)
	}
	if list, _ := svc.LoadHistory(); len(list) != 1 || list[0].Name != "a.mp4" {
		t.Errorf("删除后应只剩 a.mp4")
	}

	if err := svc.ClearHistory(); err != nil {
		t.Fatalf("清空失败: %v", err)
	}
	if list, _ := svc.LoadHistory(); len(list) != 0 {
		t.Errorf("清空后应为空，实际 %d", len(list))
	}
}

func TestResolveFFmpeg(t *testing.T) {
	st := resolveFFmpeg()
	if !st.OK {
		t.Skipf("本机没有可用的 ffmpeg，跳过（hint=%s）", st.Hint)
	}
	if st.Version == "" || st.Version == "unknown" {
		t.Errorf("版本号解析失败: %+v", st)
	}
	if st.Dir == "" {
		t.Errorf("应记录 ffmpeg 所在目录: %+v", st)
	}
	if !st.CanDownload && downloadKey() != "" {
		t.Errorf("当前平台 %s 应支持自动下载", st.Platform)
	}
	// ffprobe 必须和 ffmpeg 成套存在，否则选轨/探测会失败
	if ffprobePath() == "ffprobe" || ffprobePath() == "" {
		t.Errorf("ffprobe 未解析到实际路径: %s", ffprobePath())
	}
}

func TestCheckToolsFindsFFmpeg(t *testing.T) {
	svc := &CompressService{}
	ver, err := svc.CheckTools()
	if err != nil {
		t.Skipf("本机没有 ffmpeg，跳过: %v", err)
	}
	if ver == "" || ver == "unknown" {
		t.Errorf("版本号异常: %q", ver)
	}
}

func TestUseFFmpegDir(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows 下用 .exe，这里用脚本模拟不方便")
	}
	t.Setenv("VC_CONFIG_DIR", t.TempDir())
	dir := t.TempDir()
	for _, name := range []string{"ffmpeg", "ffprobe"} {
		path := filepath.Join(dir, name)
		script := "#!/bin/sh\necho \"ffmpeg version 9.9-fake Copyright\"\n"
		if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() { resolveFFmpeg() }) // 别把全局路径留在假二进制上

	svc := &CompressService{}
	st, err := svc.UseFFmpegDir(dir)
	if err != nil {
		t.Fatalf("启用目录失败: %v", err)
	}
	if !st.OK || st.Version != "9.9-fake" {
		t.Errorf("状态异常: %+v", st)
	}
	if ffmpegPath() != filepath.Join(dir, "ffmpeg") {
		t.Errorf("ffmpeg 路径未切换: %s", ffmpegPath())
	}

	// 选到“解压包根目录”时应该自动下钻 bin/
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"ffmpeg", "ffprobe"} {
		_ = os.WriteFile(filepath.Join(root, "bin", name), []byte("#!/bin/sh\necho \"ffmpeg version 8.8-bin\"\n"), 0o755)
	}
	if st2, err := svc.UseFFmpegDir(root); err != nil || st2.Version != "8.8-bin" {
		t.Errorf("bin 子目录兜底失败: %+v %v", st2, err)
	}
}
