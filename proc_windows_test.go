//go:build windows

package main

import (
	"context"
	"os/exec"
	"testing"
)

// Windows 上如果子进程不隐藏窗口，每次调 ffmpeg/ffprobe 都会弹出一个黑色控制台。
func TestNewCmdHidesWindow(t *testing.T) {
	cases := map[string]*exec.Cmd{
		"newCmd":        newCmd("ffmpeg", "-version"),
		"newCmdContext": newCmdContext(context.Background(), "ffmpeg", "-version"),
	}
	for name, cmd := range cases {
		if cmd.SysProcAttr == nil {
			t.Errorf("%s: SysProcAttr 为空，子进程会弹出控制台窗口", name)
			continue
		}
		if !cmd.SysProcAttr.HideWindow {
			t.Errorf("%s: HideWindow 未开启，子进程会弹出控制台窗口", name)
		}
	}
}
