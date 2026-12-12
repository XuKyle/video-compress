# 视频压缩

基于 **Go + Wails v3 + React/TypeScript** 的本地视频压缩桌面应用。核心是把视频压成 H.265 / HEVC / AV1，文件全程在本机处理，不上传。**支持 macOS / Windows / Linux**（交叉编译 Windows 无需 CGO）。

## 依赖

- Go 1.26+、Node.js 18+
- FFmpeg（含 `libx265`），需加入 PATH
  - macOS: `brew install ffmpeg`
  - Windows: 从 [gyan.dev](https://www.gyan.dev/ffmpeg/builds/) 下载 essence 包，把 `bin` 加入 PATH
  - 软件编码：`libx265`（省空间）、`libsvtav1`（AV1）；硬件编码器按平台自动探测（VideoToolbox / QSV / NVENC / AMF）

## 开发

```bash
wails3 dev                    # 热重载开发
wails3 build                  # 当前平台打包，产物在 bin/
wails3 build GOOS=windows     # 交叉编译 Windows → bin/videocompress.exe
wails3 build GOOS=linux       # 交叉编译 Linux（需 Docker，见下）
go test ./...                 # 后端测试（部分测试依赖 /tmp/vc-test-media/sample.mp4）
```

Wails v3 交叉编译：Windows 默认无 CGO，任意宿主直接编；macOS / Linux 需 CGO，先跑 `wails3 task setup:docker` 拉镜像。详细见 `wails3 docs`。

注意：Wails build 会用 `-i -clean=true` 重新生成 `frontend/bindings`，生成的模型是 **interface**（不是 class），前端不要用 `new Xxx()`。

## 功能

- 多选/拖拽多个视频（拖到窗口任意位置），`ffprobe` 探测每个文件的分辨率、码率、时长、编码等信息
- **双编码格式**：H.265/HEVC（兼容性最佳，默认）与 AV1（同画质约省 15–20%，较慢）；启动时检测本机 ffmpeg 实际支持的编码器，不支持的档位置灰
- **按质量（CRF）**：恒定质量因子，编码器自动分配码率，推荐
  - H.265：高质量 20 / 均衡 24 / 高压缩 28
  - AV1：高质量 30 / 均衡 34 / 高压缩 38（CRF 刻度与 x265 不同，按实测 PSNR 对齐）
- **按目标体积**：两遍编码（2-pass）按每个文件时长单独换算码率
- 编码速度（H.265 用 ultrafast..slower，AV1 用 SVT-AV1 的 0–13 数字档）、音轨策略（保留/转 AAC/移除）
- 硬件加速开关（VideoToolbox，仅 H.265 软件模式可用；VideoToolbox 无 AV1 编码器）
- **批量并发**：可调同时压缩 1/2/4 个（默认 2），每个文件独立进度条、状态、结果与取消
- **片段试压**：全片压制前先压 20 秒样片，给出预估全片体积和画质评分，避免白等一小时
- **画质客观评分**：压完/试压后抽样 6 秒算 PSNR + SSIM，给出"几乎无损/优秀/良好…"的人话结论
- **轨道剔除**：文件含多条音轨/字幕时，逐条展开勾选要保留的轨，其余剔除
- **参数记忆 + 自定义档位**：参数自动保存到用户配置目录，可命名保存多套档位随时切换
- **跨平台**：按操作系统显示对应硬件编码器；Windows 交叉编译产物 `bin/videocompress.exe`
- 输出文件自动生成在同目录，按编码格式加 `_h265` / `_av1` 后缀，不覆盖已有文件

## 结构

| 文件 | 作用 |
|---|---|
| `main.go` | 应用入口、服务注册、强类型事件注册、窗口配置 |
| `compress.go` | `CompressService`：选文件、探测、启动/取消压缩、进度推送、ffmpeg 命令构造 |
| `media.go` | `MediaInfo` / `MediaStream` 结构与 `ffprobe` 解析 |
| `platform.go` | 平台探测与硬件编码器质量参数映射（各厂商刻度不同） |
| `quality.go` | PSNR / SSIM 抽样评分 |
| `settings.go` | 参数与自定义档位持久化（原子写入） |
| `features_test.go` | 试压、评分、轨剔除的实测用例 |
| `frontend/src/App.tsx` | 全部 UI 与事件订阅 |
| `frontend/public/style.css` | 浅色工具风格样式 |
| `frontend/bindings/` | Wails 自动生成的 Go→TS 绑定（勿手改） |

## 关键实现

- 进度：ffmpeg `-progress pipe:1` 输出 `out_time` / `speed` / `bitrate` / `progress`，后端解析后通过 `compress:progress` 事件推给前端，200ms 节流。
- 取消：`context.WithCancel` 配合 `exec.CommandContext`，取消时杀掉 ffmpeg 进程。
- 目标体积：按 `目标大小 × 8192 × 0.98 ÷ 时长 − 音频码率` 算视频码率，2-pass 编码。
- H.265 in MP4 加 `-tag:v hvc1`，保证 Apple 设备兼容。AV1 走 `libsvtav1`，preset 是 0–13 数字档，CRF 用 30/34/38 对齐 x265 的 20/24/28。
- 批量调度在前端：后端任务本身就是 taskId 粒度，前端维护队列 + 并发槽位，完成/失败/取消事件都按 taskId 路由到对应文件，`eventBufferRef` 处理"任务已启动但 taskId 尚未回填"时的事件竞态。
- 拖放：启用 `EnableFileDrop`，根节点带 `data-file-drop-target`；Go 侧经 `WindowFilesDropped` 事件拿到真实路径，再用 `app:files-dropped` 推给前端，规避 `DataTransfer.path` 非标准属性。DOM 拖拽保留作浏览器开发模式兜底。
- 试压：截取全片 1/3 处 20 秒，用与正式压缩相同的 CRF 参数压到临时文件，按片段体积/时长外推全片体积，测完即删。
- 画质评分：ffmpeg 的 `psnr` / `ssim` 滤镜只对 6 秒样本工作，`setpts=PTS-STARTPTS` 对齐时间戳；PSNR ≥42 且 SSIM ≥0.98 判为"几乎无损"。
- 轨剔除：`ffprobe` 拿到每条流的 index，`-map 0:index` 精确选轨；字幕强制 `-c:s mov_text` 以封装进 MP4。
- 硬件编码：不按 OS 猜，实际扫描 ffmpeg `-encoders` 输出；CRF 18–30 归一到 0–1 后按厂商刻度换算（VideoToolbox `-q:v` 越大越好，QSV/AMF `-q:v/-qp` 与 NVENC `-cq` 越小越好）。
- 设置持久化：`os.UserConfigDir()/video-compress/settings.json`，写临时文件后 rename 原子替换。
