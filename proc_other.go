//go:build !windows

package main

import (
	"context"
	"os/exec"
)

// newCmd 在非 Windows 平台没有控制台窗口问题，等价于 exec.Command。
func newCmd(name string, args ...string) *exec.Cmd {
	return exec.Command(name, args...)
}

func newCmdContext(ctx context.Context, name string, args ...string) *exec.Cmd {
	return exec.CommandContext(ctx, name, args...)
}
