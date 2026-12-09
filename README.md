# QQNT Media Studio (`qq-nt-chat-media-cleanup`)

## QQ的存储空间管理就是一坨大份，于是有了这个项目
**TLDR：如果你懒得看，可以直接把GitHub链接甩给你的agent，我相信它会安排的**

面向 Windows 版 **QQ NT** 的本地聊天媒体可视化空间分析与安全清理工具（提供 **本地 Web 控制台** 与 **命令行 CLI**）。
支持按 **群聊 / 好友 / 月份 / 孤儿文件** 精确查看媒体占用与预览图/视频/动图/语音，并只删除选定的本地媒体缓存，**绝不修改或删除聊天文字数据库**。

> 基于开源项目 [Arymodu/qq-nt-chat-media-cleanup](https://github.com/Arymodu/qq-nt-chat-media-cleanup)（MIT License）二次开发增强。

> ⚠️ **使用范围与声明**
>
> - 本项目仅用于统计和清理**你本人电脑上**的 QQ 本地媒体**缓存**，不涉及登录、云端数据或他人账号。
> - 按群/好友归属对齐需要先解密本地数据库。**本项目不提供、也不分发密钥提取工具或任何 QQ 二进制文件**；如需了解，请阅读 [docs/decryption.md](docs/decryption.md) 并自行评估风险（叠甲，你懂的）。
> - 不解密数据库也可以直接使用**「按月浏览」**模式预览和清理本地媒体目录。
> - 因使用本工具导致的任何数据丢失或账号风险由使用者自行承担，**删除前请务必查看 Dry-Run 预览清单**。

---

## Web 控制台预览

![QQNT Media Studio Web 控制台预览](docs/webui-preview.png)

<details>
<summary>☀️ 点击展开：浅色主题预览</summary>

<br/>

![QQNT Media Studio 浅色主题预览](docs/webui-preview-light.png)

</details>

### 核心功能图解

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>① NTFS 硬链接无损去重</strong><br/>
      全文件 SHA-256 逐字节校验后原地硬链接合并冗余表情/图片，<strong>不删任何聊天记录即可无损释放数 GB</strong>。<br/><br/>
      <img src="docs/feat-dedup.png" alt="NTFS 硬链接无损去重" />
    </td>
    <td width="50%" valign="top">
      <strong>② Dry-Run 终审预览（含金色强制 & 绿盾保护）</strong><br/>
      精确汇总待删体积、金色跨会话强制项与绿盾保护跳过项，核对抽样清单后确认删除并<strong>毫秒级减量刷新索引</strong>。<br/><br/>
      <img src="docs/feat-dryrun.png" alt="Dry-Run 安全清理预览" />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>③ ✦ 高级教程 & 首次金色风险强制引导</strong><br/>
      内置「基础 / 高级」双标签使用教程；首次触发金色跨会话清理时强制弹出风险提醒，避免误删其他对话共用素材。<br/><br/>
      <img src="docs/feat-gold-guide.png" alt="高级教程与首次金色风险提示" />
    </td>
    <td width="50%" valign="top">
      <strong>④ 空间统计差异核对</strong><br/>
      一键对照资源管理器逻辑体积与已纳管空间，透明拆解 <code>FileRecv</code>、<code>nt_db</code>、<code>nt_temp</code> 与硬链接省下的物理空间。<br/><br/>
      <img src="docs/feat-audit.png" alt="空间统计差异核对" />
    </td>
  </tr>
</table>

## 核心功能

- **纯本地 Web 可视化控制台（仅监听 `127.0.0.1`）**
  - **三档清理等级 + 绿色盾牌完整性保护**：
    - **🔵 蓝框（查看）**：多选联合筛选浏览，不会删除任何文件；
    - **🔴 红框（安全删独享）**：仅清理当前会话独享的媒体，自动跳过并保护被其他会话共用的 `🔒 ×N` 文件；
    - **✦ 24K 金框（含跨会话共用一起删）**：在勾选框上再点一次（`空 → 红 → 金 → 空`）或点击详情页金色按钮即可升级，侧边栏四段式进度条（红/蓝/流光金/灰）会**实时高亮所有受连带波及的其他会话与容量**，并支持**锚点滚动防漂移**；首次触发会强制弹出高级教程提示跨会话删除风险；
    - **🛡️ 绿色盾牌（保护此会话完整）**：点击任意会话名称右侧的盾牌图标即可锁定该会话完整性（显示 **`保护 XXX MB`**），即使其他群开启金色清理也会自动精准剔除交集（只删 `A - B`，保住重要群聊一张不丢）。
  - **统一的三维树形视图**：**群聊（会话 → 月份）**、**好友（会话 → 月份）**、**按月浏览（月份 → 会话）**，以及 **孤儿未引用媒体**；左侧支持 **「批量选择」**（含金色开关，支持按从前往后 / 从后往前自定义数量一键加入清理或联合查看）。
  - **老 QQ 9.x 历史媒体联合管理（自动检测 · 可随时开关）**：
    - 自动检测账号根目录遗留的旧版 `Image / Video / Audio` 目录（不触碰 `Msg3.0.db` 等旧库），通过零磁盘 I/O 的 **QQ9 Base-48 文件名解码** 与 **原生 16 字节 Protobuf MD5 深度对齐**（大幅提升从老 QQ 9.x 迁移过来的聊天记录匹配率）直接还原归属；
    - 命中的旧版图片/视频自动归入对应「群聊 / 好友」与「按月浏览」并标注 **`QQ9`**；
    - 未能命中的旧版媒体单独展示在 **「旧版未对齐」** 标签页（按 `Group2 群图 / C2C 好友图 / 旧版视频 / 旧版语音` 分类），**绝不与新 QQ 孤儿文件混杂**。
  - **重复文件分析 & NTFS 硬链接无损去重**：
    - 针对 QQNT 按月重复保存、同目录双后缀及跨目录拷贝产生的冗余表情/图片，先经 **全文件 SHA-256 逐字节精确校验**，再通过 Windows 原生 NTFS 硬链接原子替换；
    - 保留全部原有路径与文件名、绝不修改聊天数据库、所有历史记录 100% 正常显示，同时立即无损释放物理硬盘空间并写入 `dedup-hardlink.csv` 审计日志；
    - 图库工具栏支持 **「合并重复显示」** 开关，可将已硬链接或完全相同的多份表情/图片副本折叠为 1 张卡片展示（勾选/保留同步生效）。
  - **工作目录自定义、一键清理明文快照 & 毫秒级减量索引**：
    - 首次启动支持自选工作目录（展示各盘剩余空间与 GB 级快照预估，可避开 C 盘并支持一键迁移）；
    - 重新分析时自动清理过期旧快照目录，设置页随时可**一键清理明文快照与计划缓存**；
    - 物理删除完成后通过内存**减量索引**秒级更新总览、会话排行与硬链接统计，无需等待全盘重新扫描。
  - **多账号切换、空间差异说明与双标签教程**：
    - 左上角支持自动扫描并切换本机多个 QQ 账号目录（也支持手动粘贴路径），按账号隔离持久化快照；
    - 点击顶部 **「为何与文件夹大小不同？」** 可一键核算整个账号目录，透明汇报页面统计与资源管理器总大小之间的差异来源；
    - 右上角提供 **「基础教程 / ✦ 高级教程」** 双标签上手指南。
  - **完整媒体预览能力**：
    - 大图自动生成 JPEG 缩略图缓存，灯箱查看无损原图；
    - 真实格式魔数识别（自动识别 QQ 存为 `.jpg`/`.png` 后缀的 `GIF89a` 动图）；
    - 视频自动加载封面并支持同屏错峰预览，**视频/动图自动播放方式与体积上限均可在右上角「预览设置」自定义**；
    - 内置 **QQ SILK v3（`.amr`）语音实时解码播放**（支持进度条拖动及导出 WAV）。
  - **多重安全保护**：
    - 默认安全红框自动保护跨会话共用 MD5；支持绿盾单会话硬保护否决权；
    - 强制 **Dry-Run 预览 → 二次确认** 流程，校验文件元数据防误删，并写入 `deleted.csv` 审计日志；
    - 实时检测 `QQ.exe` 运行状态，防止 QQ 运行时操作引起冲突。

---

## 一键安装与启动（Windows）

### 方式一：便携版单文件 EXE（最省事，免装 Python，双击即用）
1. 前往本仓库 [Releases 页面](https://github.com/iccsPr1nce/qqnt-media-studio/releases/latest) 下载 **`QQNT-Media-Studio.exe`**（单文件约 17 MB，无需安装 Python）。
2. 将它放到任意普通目录（例如 `D:\QQMediaStudio\QQNT-Media-Studio.exe`，避免放在 `%TEMP%` 等短路径下），**直接双击运行**：
   - 自动扫描并定位本机 `Tencent Files\<QQ号>\nt_qq` 目录（多账号时会提示输入序号选择）；
   - 配置、解密快照与 `sqlcipher.exe` **自动持久化保存到用户目录 `%LOCALAPPDATA%\QQNT-Media-Studio\`**（按 QQ 账号分目录存放，绝不污染 QQ 原目录；以后升级新版 EXE 或换目录启动都会自动复用，**无需重复下载 `sqlcipher.exe` 或重新解密**）；
   - 自动打开浏览器进入 `http://127.0.0.1:8765`；
   - 默认立即可用 **「按月浏览」** 查看和清理本地全部图片/动图/视频/语音；首次在界面点击 **「解锁按群 / 好友分析」** 时，会先自动检测本机已有 `sqlcipher.exe`，未检测到才从 MSYS2 自动下载一次到持久化目录。

### 方式二：源码双击一键启动（需 Python 3.9+）
1. 下载或克隆本仓库到本地普通路径（如 `D:\tools\qqnt-media-studio`）。
2. 确保已安装 Python 3.9+（推荐 Python 3.12，勾选 *Add python.exe to PATH*），直接双击 **`start_web.bat`**：
   - 首次运行会自动创建 `.venv` 虚拟环境、安装 `Pillow` 与 `pysilk-mod`，并自动从 MSYS2 下载 `sqlcipher.exe`；
   - 自动探测本机 `nt_qq` 目录并打开浏览器 `http://127.0.0.1:8765`。

### 方式三：PowerShell 命令行 / 自行打包 EXE
```powershell
# 1. 一键安装虚拟环境、Python 依赖与 SQLCipher CLI（国内网络可加 -Mirror 使用清华镜像）
.\setup.ps1 -Mirror

# 2. 启动本地 Web 控制台
.\run_local.ps1 -Action Web

# 如需显式指定 QQ 数据目录和工作目录：
.\run_local.ps1 -Action Web -Ntqq "D:\Tencent Files\<你的QQ号>\nt_qq" -Work "D:\qq-work"

# 如需自行重新打包单文件便携版 dist\QQNT-Media-Studio.exe：
.\build_exe.ps1 -Mirror
```

### 解锁「按群 / 好友」对齐分析
1. 未解密时，可直接点 **「按月浏览」** 查看并清理本地全部 `Pic / Video / Emoji / File / Ptt`。
2. 如需按具体群聊和好友查看占比并安全清理：
   - 从系统托盘彻底退出 QQ；
   - 准备好你本机 QQNT 的 16 位数据库密钥（参考 [docs/decryption.md](docs/decryption.md)）；
   - 在 Web 界面点击右上角 **「解锁按群 / 好友分析」** 输入密钥，工具会**只读复制并解密**数据库到工作目录（绝不改动原库）。

---

## 命令行（CLI）用法

除了 Web 界面，也可以继续使用命令行工作流（详见 [docs/local-runner.md](docs/local-runner.md)）：

```powershell
# 查看帮助
.\run_local.ps1 -Action Help

# 退出 QQ 后导出只读明文快照并输出空间排行
.\run_local.ps1 -Action Analyze

# 生成指定群聊/好友的清理计划（自动保护共用文件）
.\run_local.ps1 -Action Plan -Group '123456789' -Friend 'u_example' -Folders 'Pic,Video,Emoji'

# 先 Dry-Run 预览，确认无误再执行删除
.\run_local.ps1 -Action Delete -DryRun
.\run_local.ps1 -Action Delete -Apply
```

---

## 清理安全规则

1. **只删媒体文件，不触碰聊天数据库**：删除 `nt_msg.db` 会丢失全部文字聊天记录，本工具绝不改动原库。
2. **跨会话共享保护**：清理指定群聊或好友时，只删除「仅被选中会话引用」的 MD5 文件；被其他未选中会话共用的媒体会自动跳过保护。
3. **删除不可逆**：QQ 服务端只保留近期媒体，历史图片/视频/语音删除后通常无法重新下载，请务必在 Dry-Run 预览确认后再执行物理删除。
4. **退出 QQ 再操作**：导出快照与执行物理删除前需从系统托盘彻底退出 QQ。

---

## 开源依赖与致谢

- 上游基础项目：[Arymodu/qq-nt-chat-media-cleanup](https://github.com/Arymodu/qq-nt-chat-media-cleanup)（MIT License）
- [Pillow](https://python-pillow.org/)（HPND License）— 缩略图与视频封面压缩
- [pysilk-mod](https://github.com/DCZYewen/Python-Silk-Module)（BSD-3-Clause License）— QQ SILK v3 语音解码
- [SQLCipher](https://www.zetetic.net/sqlcipher/)（BSD-3-Clause License）— 运行时按需从 MSYS2 下载，不随仓库分发
- 可选增强：若系统 `PATH` 中存在 `ffmpeg` 或已安装 `opencv-python-headless`（Apache-2.0），将作为非 QQNT 原生视频封面抽帧与标准 AMR 音频转码的兜底方案。

## 目录结构

```text
setup.ps1                # 一键安装 .venv 依赖与 SQLCipher CLI
build_exe.ps1            # 打包单文件便携版 dist\QQNT-Media-Studio.exe
start_web.bat            # Windows 双击一键启动入口
run_local.ps1            # PowerShell 统一启动与 CLI 脚本
requirements.txt         # Python 依赖清单（Pillow, pysilk-mod）
scripts/
  web_ui.py              # 本地 Web 控制台后端（127.0.0.1）
  plan_by_chat.py        # 只读快照解密、按会话规划与安全删除
  qq_db.py               # QQNT 数据库解析工具
  fetch_sqlcipher.py     # 自动下载 MSYS2 SQLCipher CLI
web/
  index.html             # Web 控制台页面
  app.js                 # 前端交互逻辑
  style.css              # 浅色/深色主题与蓝看红删视觉系统
docs/
  decryption.md          # 数据库解密原理与风险说明
  local-runner.md        # 命令行与本地运行指南
  webui-preview.png      # Web 控制台主预览图（暗色）
  webui-preview-light.png # Web 控制台浅色主题预览图
  feat-*.png             # 核心功能细节配图（无损去重 / Dry-Run / 高级教程 / 空间核对）
```

## License

[MIT](LICENSE)
