package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// historyLimit 最多保留多少条记录，超出后丢弃最旧的。
const historyLimit = 200

// HistoryEntry 是一条压缩记录，用于体积/画质/参数留档与“按上次参数再压一次”。
type HistoryEntry struct {
	ID           string    `json:"id"`
	Name         string    `json:"name"`
	InputPath    string    `json:"inputPath"`
	OutputPath   string    `json:"outputPath"`
	Codec        string    `json:"codec"`        // h265 | av1
	CRF          int       `json:"crf"`          // 0 表示走了目标体积模式
	Preset       string    `json:"preset"`       // x265 档位名或 SVT-AV1 数字
	AudioMode    string    `json:"audioMode"`    // copy | aac | none
	Hardware     bool      `json:"hardware"`     //
	HWEncoder    string    `json:"hwEncoder"`    //
	TargetSizeMB float64   `json:"targetSizeMB"` // >0 表示按体积两遍编码
	InputBytes   int64     `json:"inputBytes"`
	OutputBytes  int64     `json:"outputBytes"`
	Ratio        float64   `json:"ratio"` // output/input
	ElapsedSec   float64   `json:"elapsedSec"`
	PSNR         float64   `json:"psnr"`
	SSIM         float64   `json:"ssim"`
	QualityLabel string    `json:"qualityLabel"`
	FinishedAt   time.Time `json:"finishedAt"`
}

func historyFile() (string, error) {
	// 测试用：允许把历史目录指到临时目录，避免污染真实用户配置
	if dir := os.Getenv("VC_CONFIG_DIR"); dir != "" {
		return filepath.Join(dir, "history.json"), nil
	}
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "video-compress", "history.json"), nil
}

func readHistory() ([]HistoryEntry, error) {
	path, err := historyFile()
	if err != nil {
		return []HistoryEntry{}, nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return []HistoryEntry{}, nil // 文件不存在就是空历史
	}
	var list []HistoryEntry
	if err := json.Unmarshal(data, &list); err != nil {
		// 历史文件损坏不该影响主流程，当成空列表
		return []HistoryEntry{}, nil
	}
	if list == nil {
		return []HistoryEntry{}, nil
	}
	return list, nil
}

func writeHistory(list []HistoryEntry) error {
	path, err := historyFile()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// LoadHistory 读取全部历史（新的在前）。
func (s *CompressService) LoadHistory() ([]HistoryEntry, error) {
	s.histMu.Lock()
	defer s.histMu.Unlock()
	return readHistory()
}

// ClearHistory 清空历史。
func (s *CompressService) ClearHistory() error {
	s.histMu.Lock()
	defer s.histMu.Unlock()
	return writeHistory([]HistoryEntry{})
}

// DeleteHistory 删除单条历史记录。
func (s *CompressService) DeleteHistory(id string) error {
	s.histMu.Lock()
	defer s.histMu.Unlock()
	list, _ := readHistory()
	out := make([]HistoryEntry, 0, len(list))
	for _, e := range list {
		if e.ID != id {
			out = append(out, e)
		}
	}
	if len(out) == len(list) {
		return fmt.Errorf("记录不存在")
	}
	return writeHistory(out)
}

// appendHistory 记一条历史；写盘失败只返回错误给调用方忽略，不影响压缩结果。
func (s *CompressService) appendHistory(e HistoryEntry) error {
	s.histMu.Lock()
	defer s.histMu.Unlock()
	list, _ := readHistory()
	e.ID = fmt.Sprintf("%d", time.Now().UnixNano())
	list = append([]HistoryEntry{e}, list...)
	if len(list) > historyLimit {
		list = list[:historyLimit]
	}
	return writeHistory(list)
}
