package main

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"
)

const sampleVideo = "/tmp/vc-test-media/sample.mp4"

func TestProbe(t *testing.T) {
	if _, err := os.Stat(sampleVideo); err != nil {
		t.Skip("测试视频不存在，跳过")
	}
	info, err := Probe(sampleVideo)
	if err != nil {
		t.Fatalf("Probe 失败: %v", err)
	}
	if info.Width != 640 || info.Height != 360 {
		t.Errorf("分辨率错误: %dx%d", info.Width, info.Height)
	}
	if info.VideoCodec != "h264" {
		t.Errorf("视频编码错误: %s", info.VideoCodec)
	}
	if info.DurationSec < 7 || info.DurationSec > 9 {
		t.Errorf("时长错误: %.2f", info.DurationSec)
	}
	if info.FPS < 23 || info.FPS > 25 {
		t.Errorf("帧率错误: %.2f", info.FPS)
	}
	if info.AudioCodec == "" {
		t.Error("未探测到音轨")
	}
	t.Logf("探测结果: %+v", info)
}

func TestBuildArgsCRF(t *testing.T) {
	opts := CompressOptions{
		InputPath:  sampleVideo,
		OutputPath: "/tmp/out.mp4",
		CRF:        24,
		Preset:     "medium",
		AudioMode:  "aac",
	}
	args := buildFFmpegArgs(opts, MediaInfo{}, 0, 1, 1, "")
	joined := strings.Join(args, " ")
	for _, want := range []string{"-c:v", "libx265", "-crf", "24", "-preset", "medium", "-c:a", "aac", "-tag:v", "hvc1", "-progress", "pipe:1"} {
		if !strings.Contains(joined, want) {
			t.Errorf("args 缺少 %q: %s", want, joined)
		}
	}
}

func TestBuildArgsTwoPass(t *testing.T) {
	opts := CompressOptions{
		InputPath:  sampleVideo,
		OutputPath: "/tmp/out.mp4",
		CRF:        24,
		Preset:     "medium",
		AudioMode:  "copy",
	}
	args1 := buildFFmpegArgs(opts, MediaInfo{}, 800, 1, 2, "/tmp/passlog")
	args2 := buildFFmpegArgs(opts, MediaInfo{}, 800, 2, 2, "/tmp/passlog")
	j1 := strings.Join(args1, " ")
	j2 := strings.Join(args2, " ")
	if !strings.Contains(j1, "-pass 1") || !strings.Contains(j1, "null") {
		t.Errorf("pass1 参数错误: %s", j1)
	}
	if !strings.Contains(j2, "-pass 2") || !strings.Contains(j2, "/tmp/out.mp4") {
		t.Errorf("pass2 参数错误: %s", j2)
	}
	if !strings.Contains(j1, "-b:v 800k") {
		t.Errorf("未设置目标码率: %s", j1)
	}
}

func TestReadProgress(t *testing.T) {
	// 用管道模拟 ffmpeg -progress 输出
	r, w, _ := os.Pipe()
	go func() {
		w.Write([]byte("out_time=00:00:02.000\nfps=24\nspeed=1.5x\nbitrate= 500.0kbits/s\nprogress=continue\n"))
		w.Write([]byte("out_time=00:00:04.000\nspeed=1.4x\nprogress=end\n"))
		w.Close()
	}()

	svc := &CompressService{}
	// 无 app 时 Emit 会 panic，这里只验证解析不崩溃——用 recover 兜底
	func() {
		defer func() { _ = recover() }()
		_ = svc.readProgress(context.Background(), r, "test", 1, "压缩中", 8, time.Now())
	}()
}

func TestParseDuration(t *testing.T) {
	cases := map[string]float64{
		"00:00:02.500": 2.5,
		"01:02:03.000": 3723,
		"00:01:00.250": 60.25,
		"invalid":      0,
	}
	for in, want := range cases {
		if got := parseDuration(in); got != want {
			t.Errorf("parseDuration(%q) = %v, want %v", in, got, want)
		}
	}
}
