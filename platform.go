package main

import (
	"fmt"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
)

// HWEncoder 描述一个可用的硬件 H.265 编码器。
type HWEncoder struct {
	ID      string `json:"id"`      // videotoolbox | qsv | nvenc | amf
	Name    string `json:"name"`    // 展示名
	Encoder string `json:"encoder"` // ffmpeg 编码器名
}

// PlatformInfo 供前端根据操作系统调整 UI 文案与硬件档位。
type PlatformInfo struct {
	OS        string `json:"os"` // darwin | windows | linux
	Arch      string `json:"arch"`
	HasFFmpeg bool   `json:"hasFFmpeg"`
}

// CheckPlatform 返回运行环境信息。
func (s *CompressService) CheckPlatform() PlatformInfo {
	_, err := exec.LookPath("ffmpeg")
	return PlatformInfo{
		OS:        runtime.GOOS,
		Arch:      runtime.GOARCH,
		HasFFmpeg: err == nil,
	}
}

// CheckHWEncoders 探测本机 ffmpeg 实际编译进去的硬件 H.265 编码器。
// 不按操作系统猜测——用户可能装了带 NVENC 的自定义 ffmpeg。
func (s *CompressService) CheckHWEncoders() ([]HWEncoder, error) {
	out, err := exec.Command(ffmpegPath(), "-hide_banner", "-encoders").Output()
	if err != nil {
		return nil, fmt.Errorf("读取 ffmpeg 编码器失败: %w", err)
	}
	text := string(out)
	candidates := []HWEncoder{
		{ID: "videotoolbox", Name: "Apple VideoToolbox", Encoder: "hevc_videotoolbox"},
		{ID: "qsv", Name: "Intel Quick Sync", Encoder: "hevc_qsv"},
		{ID: "nvenc", Name: "NVIDIA NVENC", Encoder: "hevc_nvenc"},
		{ID: "amf", Name: "AMD AMF", Encoder: "hevc_amf"},
	}
	res := []HWEncoder{}
	for _, c := range candidates {
		if strings.Contains(text, c.Encoder) {
			res = append(res, c)
		}
	}
	return res, nil
}

// hwQualityArgs 把 18-30 的 CRF 档位映射到硬件编码器的质量参数。
// 各厂商刻度方向和范围都不同，统一归一到 0..1（1 = 最高质量）再换算。
func hwQualityArgs(id string, crf int) []string {
	q := (30 - float64(crf)) / 12
	if q < 0 {
		q = 0
	}
	if q > 1 {
		q = 1
	}
	switch id {
	case "videotoolbox":
		// -q:v 1..100，越大越好
		return []string{"-q:v", strconv.Itoa(1 + int(q*99))}
	case "qsv":
		// -q:v 1..51，越小越好（近似 QP）
		return []string{"-q:v", strconv.Itoa(51 - int(q*50))}
	case "nvenc":
		// -cq 0..63，越小越好；配 -b:v 0 启用 CQ 模式
		return []string{"-cq", strconv.Itoa(63 - int(q*63)), "-b:v", "0"}
	case "amf":
		// -qp 0..51，越小越好
		return []string{"-qp", strconv.Itoa(51 - int(q*51))}
	default:
		// 兜底：沿用 VideoToolbox 语义
		return []string{"-q:v", strconv.Itoa(1 + int(q*99))}
	}
}
