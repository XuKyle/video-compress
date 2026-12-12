package main

import (
	"encoding/json"
	"os"
	"path/filepath"
)

// AppSettings 持久化前端参数与自定义档位。
type AppSettings struct {
	Codec       string       `json:"codec"`
	Quality     int          `json:"quality"`
	PresetIdx   int          `json:"presetIdx"`
	AudioMode   string       `json:"audioMode"`
	Hardware    bool         `json:"hardware"`
	HWEncoder   string       `json:"hwEncoder"` // videotoolbox | qsv | nvenc | amf
	Mode        string       `json:"mode"`
	TargetGB    string       `json:"targetGB"`
	Concurrency int          `json:"concurrency"`
	Presets     []UserPreset `json:"presets"`
}

// UserPreset 用户命名的自定义参数档。
type UserPreset struct {
	Name      string `json:"name"`
	Codec     string `json:"codec"`
	Quality   int    `json:"quality"`
	PresetIdx int    `json:"presetIdx"`
	AudioMode string `json:"audioMode"`
	Hardware  bool   `json:"hardware"`
	HWEncoder string `json:"hwEncoder"`
	Mode      string `json:"mode"`
	TargetGB  string `json:"targetGB"`
}

func settingsFile() (string, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "video-compress", "settings.json"), nil
}

// LoadSettings 读取设置，首次运行或文件损坏时返回默认值。
func (s *CompressService) LoadSettings() (AppSettings, error) {
	def := AppSettings{
		Codec: "h265", Quality: 1, PresetIdx: 3, AudioMode: "copy",
		Mode: "quality", TargetGB: "2.5", Concurrency: 2,
		Presets: []UserPreset{},
	}
	path, err := settingsFile()
	if err != nil {
		return def, nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return def, nil
	}
	var st AppSettings
	if err := json.Unmarshal(data, &st); err != nil {
		return def, nil
	}
	if st.Presets == nil {
		st.Presets = []UserPreset{}
	}
	if st.Codec == "" {
		st.Codec = def.Codec
	}
	if st.AudioMode == "" {
		st.AudioMode = def.AudioMode
	}
	if st.Mode == "" {
		st.Mode = def.Mode
	}
	if st.TargetGB == "" {
		st.TargetGB = def.TargetGB
	}
	if st.Concurrency < 1 {
		st.Concurrency = 2
	}
	return st, nil
}

// SaveSettings 写入设置（原子替换，避免写一半崩溃留下坏文件）。
func (s *CompressService) SaveSettings(st AppSettings) error {
	path, err := settingsFile()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
