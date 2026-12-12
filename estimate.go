package main

import (
	"fmt"
	"math"
	"strconv"
	"strings"
)

// SizeEstimate 是压缩前的输出体积预估。
// 这不是精确值：x265/AV1 都是恒定质量编码，最终体积由画面内容决定，
// 这里用「每像素码率」经验模型 + 源文件本身的码率反推内容复杂度。
type SizeEstimate struct {
	EstimatedBytes int64   `json:"estimatedBytes"`
	LowBytes       int64   `json:"lowBytes"`
	HighBytes      int64   `json:"highBytes"`
	VideoKbps      float64 `json:"videoKbps"`
	AudioKbps      float64 `json:"audioKbps"`
	Method         string  `json:"method"`     // target（按目标体积编码）| model（经验模型）
	Confidence     string  `json:"confidence"` // high | medium | low
	Note           string  `json:"note"`
}

// bpp 参考表：x265 medium、实拍内容、H.264 源归一化后的每像素位数（bit per pixel per frame）。
// CRF 每 +6 大约减半，中间线性插值即可。
var h265BppTable = []struct{ CRF, BPP float64 }{
	{16, 0.155}, {18, 0.115}, {20, 0.092}, {22, 0.072}, {23, 0.064},
	{24, 0.056}, {26, 0.043}, {28, 0.033}, {30, 0.025}, {32, 0.019}, {34, 0.0145},
}

func interpBpp(crf float64) float64 {
	if crf <= h265BppTable[0].CRF {
		return h265BppTable[0].BPP
	}
	last := h265BppTable[len(h265BppTable)-1]
	if crf >= last.CRF {
		return last.BPP
	}
	for i := 1; i < len(h265BppTable); i++ {
		a, b := h265BppTable[i-1], h265BppTable[i]
		if crf <= b.CRF {
			t := (crf - a.CRF) / (b.CRF - a.CRF)
			return a.BPP + (b.BPP-a.BPP)*t
		}
	}
	return last.BPP
}

// typicalSrcBpp 是各分辨率下「主流 H.264 片源」的典型每像素码率，
// 用来判断这个文件的内容有多复杂（高码率 = 细节多 = 同 CRF 下体积更大）。
func typicalSrcBpp(height int) float64 {
	switch {
	case height >= 2160:
		return 0.055
	case height >= 1440:
		return 0.068
	case height >= 1080:
		return 0.085
	case height >= 720:
		return 0.100
	case height >= 480:
		return 0.115
	default:
		return 0.130
	}
}

// codecBppFactor 把源文件编码器折算成「等效 H.264 码率」：
// 同画质下 HEVC 约省 40%、AV1 约省 50%，所以 HEVC 源的 bpp 要乘 1.6 才能和 H.264 比。
func codecBppFactor(codec string) float64 {
	switch strings.ToLower(codec) {
	case "hevc", "h265":
		return 1.6
	case "av1":
		return 1.9
	case "vp9":
		return 1.5
	default:
		return 1.0
	}
}

// presetFactor 是编码速度档位对体积的影响（越慢同画质越省）。
func presetFactor(opts CompressOptions) float64 {
	if opts.Codec == "av1" {
		n, err := strconv.Atoi(strings.TrimSpace(opts.Preset))
		if err != nil {
			return 1
		}
		// SVT-AV1：数字越大越快，preset 6 为基准
		return clampFloat(1+float64(n-6)*0.025, 0.82, 1.32)
	}
	switch opts.Preset {
	case "ultrafast":
		return 1.30
	case "superfast":
		return 1.22
	case "veryfast":
		return 1.14
	case "faster":
		return 1.07
	case "fast":
		return 1.04
	case "slow":
		return 0.94
	case "slower":
		return 0.89
	case "veryslow":
		return 0.85
	default:
		return 1.0
	}
}

func clampFloat(v, lo, hi float64) float64 {
	return math.Min(math.Max(v, lo), hi)
}

// keptAudioStreams 返回最终会被写进输出文件的音频流。
func keptAudioStreams(opts CompressOptions, info MediaInfo) []MediaStream {
	pick := func(s MediaStream) bool { return s.Type == "audio" }
	if len(opts.KeepStreams) == 0 {
		var out []MediaStream
		for _, s := range info.Streams {
			if pick(s) {
				out = append(out, s)
			}
		}
		return out
	}
	want := make(map[int]bool, len(opts.KeepStreams))
	for _, idx := range opts.KeepStreams {
		want[idx] = true
	}
	var out []MediaStream
	for _, s := range info.Streams {
		if pick(s) && want[s.Index] {
			out = append(out, s)
		}
	}
	return out
}

// estimateAudioKbps 估算输出的音频码率：copy 用源轨码率，转码按 128k/条。
func estimateAudioKbps(opts CompressOptions, info MediaInfo) float64 {
	if opts.AudioMode == "none" {
		return 0
	}
	streams := keptAudioStreams(opts, info)
	if len(streams) == 0 {
		return 0
	}
	if opts.AudioMode == "aac" {
		return 128 * float64(len(streams))
	}
	sum, unknown := 0.0, 0
	for _, s := range streams {
		if s.BitrateKbps > 0 {
			sum += s.BitrateKbps
		} else {
			unknown++
		}
	}
	// 容器没写单轨码率时按 128k 兜底，比直接算成 0 更接近现实
	return sum + 128*float64(unknown)
}

// complexityFactor 用源文件的视频码率反推画面复杂度，返回体积修正系数。
// 复杂度与「源码率相对典型值」不是线性关系：高细节素材在同样 CRF 下体积增长更快，
// 实测 1.4 次方更贴近。下限不写死：码率极低通常意味着画面本身简单（静态图、
// 屏幕录制），那种情况压出来确实很小，不该被「典型值」锚住。
func complexityFactor(srcBpp float64, height int, srcCodec string) float64 {
	if srcBpp <= 0 || height <= 0 {
		return 1
	}
	normalized := srcBpp * codecBppFactor(srcCodec)
	lo := 0.7
	if srcBpp < 0.02 {
		lo = clampFloat(srcBpp/0.02*0.7, 0.12, 0.7)
	}
	ratio := clampFloat(normalized/typicalSrcBpp(height), lo, 2.0)
	return math.Pow(ratio, 1.4)
}

// EstimateSize 估算「按当前参数压缩后」的输出体积。
func (s *CompressService) EstimateSize(opts CompressOptions) (SizeEstimate, error) {
	var est SizeEstimate
	if strings.TrimSpace(opts.InputPath) == "" {
		return est, fmt.Errorf("请先选择输入文件")
	}
	info, err := Probe(opts.InputPath)
	if err != nil {
		return est, err
	}
	if info.DurationSec <= 0 {
		return est, fmt.Errorf("无法读取视频时长")
	}

	audioKbps := estimateAudioKbps(opts, info)
	est.AudioKbps = audioKbps

	// 按目标体积：结果由两遍编码强行拉齐，误差很小，直接以目标为准。
	if opts.TargetSizeMB > 0 {
		total := opts.TargetSizeMB * 1024 * 1024
		est.Method = "target"
		est.Confidence = "high"
		est.EstimatedBytes = int64(total)
		est.LowBytes = int64(total * 0.93)
		est.HighBytes = int64(total * 1.06)
		if audioKbps > 0 {
			est.VideoKbps = total*8/1000/info.DurationSec - audioKbps
			if est.VideoKbps < 0 {
				est.VideoKbps = 0
			}
		}
		est.Note = "按目标体积编码，实际误差通常在 ±5% 内"
		return est, nil
	}

	codec := opts.Codec
	if codec != "av1" {
		codec = "h265"
	}
	crf := float64(opts.CRF)
	if crf < 0 || crf > 63 {
		crf = 24
	}

	// AV1 的 CRF 刻度与 x265 不同：30/34/38 约等于 x265 的 22/24/26
	eqCrf := crf
	if codec == "av1" {
		eqCrf = 22 + (crf-30)*0.5
	}

	bpp := interpBpp(eqCrf)
	factor := presetFactor(opts)

	// 内容复杂度：用源文件的实际视频码率反推，再按源编码器归一化
	srcVideoKbps := info.BitrateKbps - audioKbps
	if srcVideoKbps <= 0 && opts.AudioMode == "none" {
		srcVideoKbps = info.BitrateKbps
	}
	fps := info.FPS
	if fps <= 0 {
		fps = 25
	}
	if srcVideoKbps > 0 && info.Width > 0 && info.Height > 0 {
		srcBpp := srcVideoKbps * 1000 / (float64(info.Width) * float64(info.Height) * fps)
		factor *= complexityFactor(srcBpp, info.Height, info.VideoCodec)
	}

	// 硬件编码是恒定 QP，同画质下码率比 x265 slow 高不少
	hardware := opts.Hardware && codec != "av1"
	if hardware {
		factor *= 1.35
	}
	// 同画质下 AV1 比 HEVC 再省约 20%
	if codec == "av1" {
		factor *= 0.80
	}

	videoBits := bpp * factor * float64(info.Width) * float64(info.Height) * fps * info.DurationSec
	videoBytes := videoBits / 8
	audioBytes := audioKbps * 1000 / 8 * info.DurationSec
	total := (videoBytes + audioBytes) * 1.01 // 容器开销

	est.Method = "model"
	est.EstimatedBytes = int64(total)
	est.VideoKbps = videoBits / info.DurationSec / 1000

	if hardware {
		est.Confidence = "low"
		est.LowBytes = int64(total * 0.58)
		est.HighBytes = int64(total * 1.70)
		est.Note = "硬件编码的体积波动较大，建议先试压确认"
	} else {
		est.Confidence = "medium"
		est.LowBytes = int64(total * 0.72)
		est.HighBytes = int64(total * 1.38)
		est.Note = "按画质档位与画面复杂度估算，点「试压」可精确到 ±10%"
	}

	// 源文件已经被压得很狠时，重编码很可能压不回来、甚至更大。
	// 把上限抬到源体积之上，让这个风险直接出现在数字里，而不是等压完才发现。
	if info.SizeBytes > 0 && est.EstimatedBytes < info.SizeBytes &&
		est.HighBytes < int64(float64(info.SizeBytes)*1.15) {
		est.HighBytes = int64(float64(info.SizeBytes) * 1.35)
		est.Note = "源文件已经压得较狠，实际可能接近甚至大于原文件；建议改用目标体积，或先试压确认"
	}
	return est, nil
}
