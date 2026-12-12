# VideoCompress · 视频压缩

本地视频压缩桌面应用：把大体积视频压成 **H.265 / HEVC / AV1**，文件全程在本机处理，不上传、不联网（除首次下载 FFmpeg）。基于 **Go + Wails v3 + React/TypeScript**，支持 macOS / Windows，Linux 可自行编译。

## 下载安装

从 [Releases](https://github.com/XuKyle/video-compress/releases) 下载对应平台的文件。

| 平台 | 文件 | 说明 |
|---|---|---|
| macOS（Apple Silicon / Intel） | `VideoCompress-0.1.1.dmg` | 通用二进制，拖到「应用程序」即可 |
| Windows 10/11（x64） | `VideoCompress-0.1.1-x64-setup.exe` | NSIS 安装包，含卸载程序 |

**当前版本未做代码签名**，首次打开会被系统拦一下，属正常现象：

- **macOS**：会提示「无法打开，因为 Apple 无法检查其是否包含恶意软件」。两种放行方式：
  - 在访达里**右键点击应用 → 打开 → 再点「打开」**（只需一次）
  - 或在终端执行 `xattr -dr com.apple.quarantine /Applications/VideoCompress.app`
- **Windows**：SmartScreen 提示「Windows 已保护你的电脑」，点**「更多信息」→「仍要运行」**。

### 关于 FFmpeg

应用**不需要你手动安装 FFmpeg**。启动时会按顺序查找：环境变量 `VC_FFMPEG_DIR` → 你上次手动指定的目录 → 应用数据目录 → 应用包内 → Homebrew / 常见安装路径 → `PATH`。

一个都找不到时，会自动弹出安装窗口，点「自动下载安装」即可（约 20–30MB，装到用户目录，不写系统目录）。下载失败时可改用「选择已安装的文件夹」，或 `brew install ffmpeg` 后选择 `/opt/homebrew/bin`。

## 功能

- 多选 / 拖拽多个视频（拖到窗口任意位置），`ffprobe` 探测分辨率、码率、时长、编码
- **双编码格式**：H.265/HEVC（兼容性最佳，默认）与 AV1（同画质约省 15–20%，较慢）；启动时检测本机 ffmpeg 实际支持的编码器，不支持的档位置灰
- **按质量（CRF）**：恒定质量因子，编码器自动分配码率，推荐
  - H.265：高质量 20 / 均衡 24 / 高压缩 28
  - AV1：高质量 30 / 均衡 34 / 高压缩 38（CRF 刻度与 x265 不同，按实测 PSNR 对齐）
- **按目标体积**：两遍编码按每个文件时长单独换算码率
- 编码速度档（H.265 用 ultrafast..slower，AV1 用 SVT-AV1 的 0–13 数字档）、音轨策略（保留 / 转 AAC / 移除）
- 硬件加速开关（VideoToolbox / QSV / NVENC / AMF，按实际编码器探测，不按系统猜）
- **批量并发**：可调同时压缩 1/2/4 个，每个文件独立进度条、状态、结果与取消
- **片段试压**：全片压制前先压 20 秒样片，给出预估全片体积，避免白等一小时
- **画质客观评分**：抽样 6 秒算 PSNR + SSIM，给出「几乎无损 / 优秀 / 良好」的人话结论
- **轨道剔除**：文件含多条音轨 / 字幕时，逐条展开勾选要保留的轨
- **压缩历史**：记录每次压缩的参数与体积对比，支持「按上次参数再压一遍」
- **参数记忆 + 自定义档位**：参数自动保存到用户配置目录，可命名保存多套档位
- **深色模式**：跟随系统深浅色
- **快捷键**：`⌘/Ctrl + O` 添加文件、`⌘/Ctrl + ↩` 开始、`Esc` 取消
- 输出自动生成在源文件同目录，按编码加 `_h265` / `_av1` 后缀，重名自动加序号，**不覆盖已有文件**
- 取消或失败会清理掉已写入的半成品，不留垃圾

## 常见问题

**压完反而变大了？**
`CRF` 是恒定质量算法，只保证画质不塌，码率由内容决定。如果源文件本身已经被压得很狠（每像素码率 < 0.06 bit），重编码只会变大——界面会给出琥珀色预警。这种文件请改用「按目标体积」模式填一个目标值。同理，体积变大时结果区会标红并说明原因，可一键删除产物。

**AV1 和 H.265 选哪个？**
同画质 AV1 约省 15–20% 体积，但编码慢很多、播放兼容性差（老设备 / 部分播放器不支持）。日常用 H.265，追求极限体积用 AV1。

## 开发

```bash
wails3 dev                     # 热重载开发
wails3 build                   # 当前平台构建 → bin/VideoCompress
wails3 build GOOS=windows      # 交叉编译 Windows → bin/VideoCompress.exe
go test ./                     # 后端测试
cd frontend && npx tsc --noEmit   # 前端类型检查
```

Wails v3 交叉编译：Windows 默认无 CGO，任意宿主直接编；macOS / Linux 需 CGO，先跑 `wails3 task setup:docker` 拉镜像。

注意：`wails3 build` 会用 `-i -clean=true` 重新生成 `frontend/bindings`，生成的模型是 **interface**（不是 class），前端不要用 `new Xxx()`。

### 构建发布产物

```bash
# macOS：universal（arm64 + amd64）应用包 + dmg
wails3 task darwin:package:universal
wails3 task darwin:create:dmg

# Windows：NSIS 安装包（需 makensis，macOS 上可用 brew install makensis）
wails3 task windows:package
```

版本号与产品信息统一在 `build/config.yml` 的 `info` 段维护，改完执行 `wails3 task common:update:build-assets` 重新生成 `Info.plist` / `windows/info.json` / NSIS 定义。**不要手改这些生成物**，会被覆盖。

> 图标注意：项目用 `build/appicon.png` 直接生成 `icons.icns`，没有使用 Icon Composer（`build/darwin/Assets.car`、`CFBundleIconName` 均已移除）。重新生成资产后需确认 `.app` 图标没有变回白框。

## 结构

| 文件 | 作用 |
|---|---|
| `main.go` | 应用入口、服务注册、强类型事件注册、窗口配置 |
| `compress.go` | `CompressService`：选文件、探测、启动/取消压缩、进度推送、ffmpeg 命令构造 |
| `media.go` | `MediaInfo` / `MediaStream` 结构与 `ffprobe` 解析 |
| `platform.go` | 平台探测与硬件编码器质量参数映射（各厂商刻度不同） |
| `quality.go` | PSNR / SSIM 抽样评分 |
| `settings.go` | 参数与自定义档位持久化（原子写入） |
| `history.go` | 压缩历史记录（`history.json`，上限 200 条） |
| `ffmpeg.go` | FFmpeg 路径解析、自动下载安装、手动指定目录 |
| `*_test.go` | 试压、评分、轨剔除、路径解析、历史、进度归一化的用例 |
| `frontend/src/App.tsx` | 全部 UI 与事件订阅 |
| `frontend/public/style.css` | 浅色 / 深色两套主题变量 |
| `frontend/bindings/` | Wails 自动生成的 Go→TS 绑定（勿手改） |

## 关键实现

- 进度：ffmpeg `-progress pipe:1` 输出 `out_time` / `speed` / `bitrate` / `progress`，后端解析后经 `compress:progress` 推给前端，200ms 节流；两遍编码按 pass 归一化到 0–50% / 50–100%，不会回跳。
- 取消：`context.WithCancel` + `exec.CommandContext` 杀掉 ffmpeg，并删除已写入的半成品输出。
- 目标体积：按 `目标大小 × 8192 × 0.98 ÷ 时长 − 音频码率` 算视频码率，2-pass 编码。
- H.265 in MP4 加 `-tag:v hvc1`，保证 Apple 设备兼容。AV1 走 `libsvtav1`，preset 是 0–13 数字档，CRF 用 30/34/38 对齐 x265 的 20/24/28。
- 批量调度在前端：后端任务是 taskId 粒度，前端维护队列 + 并发槽位，完成/失败/取消事件按 taskId 路由，`eventBufferRef` 处理「任务已启动但 taskId 尚未回填」的事件竞态。
- 输出路径防冲突：并发任务在锁内抢占路径，已存在或已被占用的自动加 `_2`、`_3`，不依赖 `-y` 覆盖。
- 拖放：`EnableFileDrop` + 根节点 `data-file-drop-target`，Go 侧经 `WindowFilesDropped` 拿真实路径再推给前端，规避 `DataTransfer.path` 非标准属性；DOM 拖拽保留作浏览器开发模式兜底。
- 试压：截取全片 1/3 处 20 秒，用与正式压缩相同的参数压到临时文件，按片段体积/时长外推全片体积，测完即删。
- 画质评分：`psnr` / `ssim` 滤镜只对 6 秒样本工作，`setpts=PTS-STARTPTS` 对齐时间戳；PSNR ≥42 且 SSIM ≥0.98 判为「几乎无损」。
- 轨剔除：`ffprobe` 拿每条的流 index，`-map 0:index` 精确选轨；字幕强制 `-c:s mov_text` 以便封装进 MP4。
- 硬件编码：扫描 ffmpeg `-encoders` 实际输出；CRF 18–30 归一到 0–1 后按厂商刻度换算（VideoToolbox `-q:v` 越大越好，QSV/AMF 与 NVENC 越小越好）。
- 设置持久化：`os.UserConfigDir()/video-compress/`，写临时文件后 rename 原子替换。

## 许可

[Apache-2.0](LICENSE)

应用本身不打包 FFmpeg，只在需要时下载到用户目录，因此不承担 FFmpeg 二进制再分发的许可义务。若自行将 FFmpeg 一并分发，请注意其构建可能为 GPL，需相应履行 GPL 条款。
