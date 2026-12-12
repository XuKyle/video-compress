package main

import (
	"encoding/json"
	"fmt"
	"os/exec"
	"strconv"
	"strings"
)

// MediaInfo 是 ffprobe 探测出的媒体概要信息。
type MediaInfo struct {
	Path        string  `json:"path"`
	Name        string  `json:"name"`
	SizeBytes   int64   `json:"sizeBytes"`
	DurationSec float64 `json:"durationSec"`
	Width       int     `json:"width"`
	Height      int     `json:"height"`
	FPS         float64 `json:"fps"`
	VideoCodec  string  `json:"videoCodec"`
	AudioCodec  string  `json:"audioCodec"`
	Channels    int     `json:"channels"`
	BitrateKbps float64 `json:"bitrateKbps"`
	Format      string  `json:"format"`
}

// Estimate 按目标码率估算输出体积（MB）。
func (m MediaInfo) EstimateMB(bitrateKbps float64) float64 {
	if bitrateKbps <= 0 {
		return 0
	}
	// 1 kbps * 1s = 1000 bit；音频按 128kbps 计。
	kbps := bitrateKbps + 128
	return kbps * m.DurationSec / 8 / 1000
}

type probeResult struct {
	Format struct {
		Duration string `json:"duration"`
		Size     string `json:"size"`
		BitRate  string `json:"bit_rate"`
		FormatName string `json:"format_name"`
	} `json:"format"`
	Streams []struct {
		CodecType string `json:"codec_type"`
		CodecName string `json:"codec_name"`
		Width     int    `json:"width"`
		Height    int    `json:"height"`
		Channels  int    `json:"channels"`
		AvgFrameRate string `json:"avg_frame_rate"`
		RFrameRate   string `json:"r_frame_rate"`
	} `json:"streams"`
}

var errNoVideo = fmt.Errorf("文件中没有视频流")

// Probe 用 ffprobe 读取媒体信息。
func Probe(path string) (MediaInfo, error) {
	var info MediaInfo
	cmd := exec.Command("ffprobe", "-v", "error", "-print_format", "json",
		"-show_format", "-show_streams", path)
	out, err := cmd.Output()
	if err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			return info, fmt.Errorf("ffprobe 失败: %s", strings.TrimSpace(string(ee.Stderr)))
		}
		return info, fmt.Errorf("无法执行 ffprobe: %w（确认已安装 FFmpeg 并加入 PATH）", err)
	}

	var p probeResult
	if err := json.Unmarshal(out, &p); err != nil {
		return info, fmt.Errorf("解析 ffprobe 输出失败: %w", err)
	}

	info.Path = path
	info.Name = baseName(path)
	info.SizeBytes, _ = strconv.ParseInt(p.Format.Size, 10, 64)
	info.DurationSec, _ = strconv.ParseFloat(p.Format.Duration, 64)
	info.BitrateKbps, _ = strconv.ParseFloat(p.Format.BitRate, 64)
	if info.BitrateKbps > 0 {
		info.BitrateKbps /= 1000
	}
	info.Format = p.Format.FormatName

	for _, s := range p.Streams {
		switch s.CodecType {
		case "video":
			if info.Width == 0 { // 取第一条视频流
				info.Width = s.Width
				info.Height = s.Height
				info.VideoCodec = s.CodecName
				info.FPS = parseFPS(s.AvgFrameRate)
				if info.FPS == 0 {
					info.FPS = parseFPS(s.RFrameRate)
				}
			}
		case "audio":
			if info.AudioCodec == "" {
				info.AudioCodec = s.CodecName
				info.Channels = s.Channels
			}
		}
	}
	if info.Width == 0 {
		return info, errNoVideo
	}
	return info, nil
}

func parseFPS(s string) float64 {
	if s == "" || s == "0/0" {
		return 0
	}
	parts := strings.Split(s, "/")
	if len(parts) == 1 {
		v, _ := strconv.ParseFloat(parts[0], 64)
		return v
	}
	num, err1 := strconv.ParseFloat(parts[0], 64)
	den, err2 := strconv.ParseFloat(parts[1], 64)
	if err1 != nil || err2 != nil || den == 0 {
		return 0
	}
	return num / den
}
