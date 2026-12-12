package main

import (
	"math"
	"testing"
)

func TestInterpBpp(t *testing.T) {
	// 单调递减：CRF 越高体积越小
	prev := math.Inf(1)
	for crf := 16.0; crf <= 34; crf += 0.5 {
		got := interpBpp(crf)
		if got >= prev {
			t.Fatalf("CRF %.1f 的 bpp %.5f 没有随 CRF 递减（上一个 %.5f）", crf, got, prev)
		}
		prev = got
	}
	// 边界必须被夹住，不能外推出负数
	if v := interpBpp(0); v != h265BppTable[0].BPP {
		t.Errorf("CRF 0 应取下限，实际 %v", v)
	}
	if v := interpBpp(63); v != h265BppTable[len(h265BppTable)-1].BPP {
		t.Errorf("CRF 63 应取上限，实际 %v", v)
	}
	// 表内的点必须精确命中
	for _, p := range h265BppTable {
		if got := interpBpp(p.CRF); math.Abs(got-p.BPP) > 1e-9 {
			t.Errorf("CRF %v 应等于表值 %v，实际 %v", p.CRF, p.BPP, got)
		}
	}
}

func TestAv1CrfEquivalence(t *testing.T) {
	// 前端档位 30/34/38 约等于 x265 的 22/24/26，预估用同一个折算公式
	cases := []struct{ av1, wantH265 float64 }{
		{30, 22}, {34, 24}, {38, 26},
	}
	for _, c := range cases {
		eq := 22 + (c.av1-30)*0.5
		if math.Abs(eq-c.wantH265) > 0.01 {
			t.Errorf("AV1 CRF %v 折算应为 %v，实际 %v", c.av1, c.wantH265, eq)
		}
	}
}

func TestPresetFactor(t *testing.T) {
	// 越慢同画质越省
	order := []string{"ultrafast", "veryfast", "medium", "slow", "slower"}
	prev := math.Inf(1)
	for _, p := range order {
		f := presetFactor(CompressOptions{Codec: "h265", Preset: p})
		if f >= prev {
			t.Errorf("preset %s 的体积系数 %.2f 应小于上一档 %.2f", p, f, prev)
		}
		prev = f
	}
	if f := presetFactor(CompressOptions{Codec: "h265", Preset: "medium"}); f != 1.0 {
		t.Errorf("medium 应为基准 1.0，实际 %v", f)
	}
	// AV1 的 preset 是数字，越大越快
	fast := presetFactor(CompressOptions{Codec: "av1", Preset: "12"})
	slow := presetFactor(CompressOptions{Codec: "av1", Preset: "2"})
	if fast <= slow {
		t.Errorf("AV1 preset 12 应比 preset 2 体积更大（fast=%v slow=%v）", fast, slow)
	}
	// 非法 preset 不应把估算打成 0
	if f := presetFactor(CompressOptions{Codec: "av1", Preset: "abc"}); f != 1.0 {
		t.Errorf("非法 preset 应回退 1.0，实际 %v", f)
	}
}

func TestEstimateAudioKbps(t *testing.T) {
	info := MediaInfo{
		Streams: []MediaStream{
			{Index: 0, Type: "video"},
			{Index: 1, Type: "audio", BitrateKbps: 192},
			{Index: 2, Type: "audio", BitrateKbps: 128},
			{Index: 3, Type: "subtitle"},
		},
	}
	cases := []struct {
		name string
		opts CompressOptions
		want float64
	}{
		{"关闭音频", CompressOptions{AudioMode: "none"}, 0},
		{"copy 全部音轨累加", CompressOptions{AudioMode: "copy"}, 320},
		{"只保留第二条音轨", CompressOptions{AudioMode: "copy", KeepStreams: []int{0, 2}}, 128},
		{"转码按 128k/条", CompressOptions{AudioMode: "aac"}, 256},
		{"只保留视频", CompressOptions{AudioMode: "copy", KeepStreams: []int{0}}, 0},
	}
	for _, c := range cases {
		if got := estimateAudioKbps(c.opts, info); math.Abs(got-c.want) > 1e-9 {
			t.Errorf("%s: 应得 %v kbps，实际 %v", c.name, c.want, got)
		}
	}

	// 没有音轨的文件：copy 模式不该凭空算出 128k
	videoOnly := MediaInfo{Streams: []MediaStream{{Index: 0, Type: "video"}}}
	if got := estimateAudioKbps(CompressOptions{AudioMode: "copy"}, videoOnly); got != 0 {
		t.Errorf("无音轨时应为 0，实际 %v", got)
	}
}

func TestTypicalSrcBpp(t *testing.T) {
	// 分辨率越高，典型每像素码率越低（大画面冗余更多）
	prev := 0.0
	for _, h := range []int{480, 720, 1080, 1440, 2160} {
		v := typicalSrcBpp(h)
		if v <= 0 {
			t.Fatalf("%dp 的典型 bpp 不应为 %v", h, v)
		}
		if prev > 0 && v >= prev {
			t.Errorf("%dp 的典型 bpp %.3f 应低于上一档 %.3f", h, v, prev)
		}
		prev = v
	}
}

func TestComplexityFactor(t *testing.T) {
	// 典型 1080p H.264 源（0.085 bpp）应落回基准 1.0
	if got := complexityFactor(0.085, 1080, "h264"); math.Abs(got-1) > 0.02 {
		t.Errorf("典型源的系数应为 1.0，实际 %.3f", got)
	}
	// 高细节素材（码率高出典型值一倍）体积系数必须明显变大
	high := complexityFactor(0.17, 1080, "h264")
	if high < 1.5 {
		t.Errorf("高细节素材系数应 > 1.5，实际 %.3f", high)
	}
	// 静态图/屏幕录制（bpp 极低）应该允许压得很小
	simple := complexityFactor(0.005, 1080, "h264")
	if simple > 0.25 {
		t.Errorf("极低码率内容的系数应 < 0.25，实际 %.3f", simple)
	}
	// coalesce: 同样 bpp 下 HEVC 源折算的 H.264 等效码率更高，系数应更大
	if hevc, h264 := complexityFactor(0.06, 1080, "hevc"), complexityFactor(0.06, 1080, "h264"); hevc <= h264 {
		t.Errorf("HEVC 源应折算到更高复杂度（hevc=%.3f h264=%.3f）", hevc, h264)
	}
	// 探测失败（没有码率）时不能把系数打成 0
	if got := complexityFactor(0, 0, ""); got != 1 {
		t.Errorf("缺失码率时应回退 1.0，实际 %.3f", got)
	}
	// 极端值必须有边界，不能算出 0 或无穷
	if got := complexityFactor(5, 2160, "av1"); got <= 0 || math.IsInf(got, 0) {
		t.Errorf("极端高码率应被夹住，实际 %.3f", got)
	}
}
