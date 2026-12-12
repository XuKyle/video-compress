package main

import (
	"embed"
	"log"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

//go:embed all:frontend/dist
var assets embed.FS

// FilesDroppedEvent 是 OS 原生拖放文件的事件载荷（路径由 Go 侧提供，规避 DataTransfer.path 非标准属性）。
type FilesDroppedEvent struct {
	Paths []string `json:"paths"`
}

func init() {
	// 注册强类型事件，绑定生成器会据此生成类型安全的 TS API。
	application.RegisterEvent[CompressProgress]("compress:progress")
	application.RegisterEvent[CompressResult]("compress:done")
	application.RegisterEvent[CompressError]("compress:error")
	application.RegisterEvent[CompressCancelled]("compress:cancelled")
	application.RegisterEvent[FFmpegProgress]("ffmpeg:progress")
	application.RegisterEvent[FilesDroppedEvent]("app:files-dropped")
}

func main() {
	app := application.New(application.Options{
		Name:        "Video Compress",
		Description: "本地视频压缩工具 - H.265 / HEVC",
		Services: []application.Service{
			application.NewService(&CompressService{tasks: make(map[string]*compressTask)}),
		},
		Assets: application.AssetOptions{
			Handler: application.AssetFileServerFS(assets),
		},
		Mac: application.MacOptions{
			ApplicationShouldTerminateAfterLastWindowClosed: true,
		},
	})

	window := app.Window.NewWithOptions(application.WebviewWindowOptions{
		Title:            "视频压缩",
		Width:            1020,
		Height:           720,
		MinWidth:         860,
		MinHeight:        600,
		BackgroundColour: application.NewRGB(247, 248, 250),
		URL:              "/",
		EnableFileDrop:   true,
		Mac: application.MacWindow{
			InvisibleTitleBarHeight: 50,
			Backdrop:                application.MacBackdropTranslucent,
			TitleBar:                application.MacTitleBarHiddenInset,
		},
	})

	// WebView 的 DataTransfer.path 是非标准属性，部分环境拿不到；
	// 用 Wails 原生文件拖放事件兜底，拖到任意带 data-file-drop-target 的元素即触发。
	window.OnWindowEvent(events.Common.WindowFilesDropped, func(e *application.WindowEvent) {
		files := e.Context().DroppedFiles()
		if len(files) == 0 {
			return
		}
		application.Get().Event.Emit("app:files-dropped", FilesDroppedEvent{Paths: files})
	})

	if err := app.Run(); err != nil {
		log.Fatal(err)
	}
}
