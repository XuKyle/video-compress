package main

import (
	"os"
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
