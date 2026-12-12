//go:build windows

package main

import (
	"context"
	"os/exec"
	"syscall"
)

// newCmd 创建外部命令。Windows 上必须隐藏窗口：本应用是 GUI 程序，
// 直接启动 ffmpeg/ffprobe 会给每个子进程分配一个黑色控制台窗口。
func newCmd(name string, args ...string) *exec.Cmd {
	cmd := exec.Command(name, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	return cmd
}

func newCmdContext(ctx context.Context, name string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	return cmd
}
