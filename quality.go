package main

import (
	"fmt"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
)

// QualityScore 是抽样对比原片与压后文件的客观画质评分。
type QualityScore struct {
	PSNR      float64 `json:"psnr"`      // 峰值信噪比 dB，越大越好，0 表示无法计算
	SSIM      float64 `json:"ssim"`      // 结构相似度 0..1，越大越好
	SampleSec float64 `json:"sampleSec"` // 实际抽样时长
	Label     string  `json:"label"`     // 人话结论
}

var (
	rePSNR = regexp.MustCompile(`average:([0-9.]+)`)
	reSSIM = regexp.MustCompile(`All:([0-9.]+)`)
)

// measureQuality 在指定位置抽取一小段，比较 input 与 output 的 PSNR/SSIM。
// inSeek 是原片中的起点（试压片段从 0 开始，所以 outSeek 传 0）。
func measureQuality(input, output string, inSeek, outSeek, sampleSec float64) QualityScore {
	score := QualityScore{SampleSec: sampleSec}
	if sampleSec <= 0 {
		sampleSec = 6
		score.SampleSec = sampleSec
	}

	runFilter := func(filter string, re *regexp.Regexp) float64 {
		args := []string{
			"-hide_banner", "-nostdin", "-nostats",
			"-ss", fmt.Sprintf("%.3f", inSeek), "-t", fmt.Sprintf("%.3f", sampleSec), "-i", input,
			"-ss", fmt.Sprintf("%.3f", outSeek), "-t", fmt.Sprintf("%.3f", sampleSec), "-i", output,
			"-lavfi", filter, "-an", "-f", "null", "-",
		}
		cmd := exec.Command(ffmpegPath(), args...)
		out, err := cmd.CombinedOutput()
		if err != nil {
			return 0
		}
		m := re.FindSubmatch(out)
		if len(m) < 2 {
			return 0
		}
		v, _ := strconv.ParseFloat(string(m[1]), 64)
		return v
	}

	base := "[0:v]setpts=PTS-STARTPTS,format=yuv420p[a];[1:v]setpts=PTS-STARTPTS,format=yuv420p[b];"
	score.PSNR = runFilter(base+"[a][b]psnr", rePSNR)
	score.SSIM = runFilter(base+"[a][b]ssim", reSSIM)
	score.Label = qualityLabel(score.PSNR, score.SSIM)
	return score
}

func qualityLabel(psnr, ssim float64) string {
	if psnr <= 0 && ssim <= 0 {
		return "无法评估"
	}
	switch {
	case psnr >= 42 && ssim >= 0.98:
		return "几乎无损"
	case psnr >= 38 && ssim >= 0.95:
		return "优秀"
	case psnr >= 34 && ssim >= 0.90:
		return "良好"
	case psnr >= 30 && ssim >= 0.85:
		return "可接受"
	default:
		return "明显损失"
	}
}

// qualitySummary 给 UI 显示的一行摘要。
func qualitySummary(q QualityScore) string {
	if q.Label == "无法评估" {
		return "画质评分不可用"
	}
	parts := []string{}
	if q.PSNR > 0 {
		parts = append(parts, fmt.Sprintf("PSNR %.1f dB", q.PSNR))
	}
	if q.SSIM > 0 {
		parts = append(parts, fmt.Sprintf("SSIM %.4f", q.SSIM))
	}
	return strings.Join(parts, " · ")
}
