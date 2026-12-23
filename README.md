# Muse 自动审批 + 自动填密码

> 💬 交流群（Discord）：[点击加入](https://discord.gg/6PrcSSQBUr) —— 问题反馈、新版本通知、Muse 玩法交流 ｜ QQ 交流群：`1130324020`

<p align="center">
  <img src="icons/icon128.png" alt="Muse Auto Approve Logo" width="96" height="96" />
</p>

<p align="center">
  <b>简体中文</b> · <a href="README_en.md">English</a>
</p>

<p align="center">
  <b>面向 <a href="https://muse.ai">Muse.ai</a> 的审批与浏览器凭据自动化脚本</b><br>
  审批：RPC 协议优先 + DOM 穿透兜底<br>
  填密：HatchRpc 静默入库 + 跨会话 + 隐身 DOM 兜底<br>
  单胶囊 · 三标签面板 · 自定义细滚动条 · 左键面板 / 右键清零 / 按住拖拽
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Version-8.0.9-emerald?style=flat-square" alt="Version" />
  <img src="https://img.shields.io/badge/Manifest-V3-blue?style=flat-square" alt="Manifest V3" />
  <img src="https://img.shields.io/badge/Tampermonkey-Supported-green?style=flat-square" alt="Tampermonkey" />
  <img src="https://img.shields.io/badge/License-MIT-purple?style=flat-square" alt="License" />
</p>

---

## 演示

![Muse 自动审批 + 自动填密码演示](assets/demo.gif)

<p align="center">
  <img src="assets/screenshot-approval.png" alt="自动审批面板" width="300" />
  <img src="assets/screenshot-autofill.png" alt="自动填密码面板" width="300" />
</p>

---

## 核心能力

- **审批协议线（主引擎）**
  通过 React Fiber 提取活跃 `HatchRpc`，持续查询 `egress.approvals`，按 `allow_always → allow_once → allow` 档位链决策；决策后进入对账队列，只有待批列表消失才确认计数，并带请求超时、连接错误分类与指数退避。

- **审批 DOM 兜底线（备用引擎）**
  协议未就绪、断连或超时时，穿透页面与 Shadow DOM，按五级档位匹配按钮；校验审批上下文（配对拒绝按钮 / 审批提示语，且不把按钮自身文字当线索），点击后延迟验收，未生效不虚增计数。自动跳过 `role="menu"` / `role="listbox"` 及 Radix 下拉、子菜单项，不会自动选中「更多」等菜单里的选项；普通「共享页面」按钮需有真正审批线索或「不分享」配对才会点击。

- **填密协议线（跨会话）**
  从 `sessions.list` + `chat.history` 拉取当前会话、主通道（`channel: all`，包含主会话事件）与其余会话轮转历史；解析 `message.assistant` 事件中的 `credentials_vault`、`capture`、`page_url`、`captureContext`、`capture_authorization` 等元数据；调用 `credentials.capture` 写入保险库（完整包失败自动降级精简包）。主会话与其他会话弹卡时，无需切回对应会话。

- **填密 DOM 兜底线**
  协议失败或手动打开凭据弹窗时，自动填账号密码并点击「输入 / 下一步 / 继续 / 保存 / 确定 / 创建」等按钮；自动兜底时隐藏弹窗（3.5 秒超时自动显形防卡死）。「安全凭证存储库 / 选择登录方式」卡（如 Google / 账号和密码）会优先选「账号和密码」，不点 Google。

- **去重与状态**
  已处理卡片按 key + `page_url` 双重匹配，卡住 30 秒冷却与并发占位；识别 `credential_capture_completed` 完成态；已保存卡片不会重复提交。

- **统一界面**
  单胶囊显示审批与填密计数；左键打开面板（自动审批 / 自动填密码 / 日志）；右键只清零计数（保留已处理卡片记录）；按住拖拽并记忆位置；`Alt+P` 打开面板，`Esc` 关闭；Shadow DOM 暗黑毛玻璃风格与自定义 6px 细滚动条。

---

## 安装与使用

### 方式一：油猴脚本（推荐）

1. 安装 [Tampermonkey](https://www.tampermonkey.net/) 或兼容脚本管理器；在 Chrome 扩展详情中开启「允许运行用户脚本」。
2. **先停用旧版** `Muse 自动审批`（7.x）与独立的 `Muse 协议优先自动填密码`（2.x），避免多个实例同时写保险库或抢占按钮。
3. 打开 [`muse-auto-approve.user.js`](./muse-auto-approve.user.js)，完整复制源码；或在 Raw 页面点击一键安装。
4. 在油猴编辑器中按 `Ctrl+A` 覆盖粘贴，`Ctrl+S` 保存，然后刷新 `https://muse.ai/`。
5. 左键点胶囊 →「自动填密码」→ 填通用账号密码 → 点「保存并扫描」。
6. 面板标题应显示 `v8.0.9`。

> 更新脚本后必须刷新 muse.ai，否则页面内仍运行旧内存版本。

> **手机版**：手机浏览器（需支持油猴脚本管理器）可安装 [`muse-auto-approve-mobile.user.js`](./muse-auto-approve-mobile.user.js)，提供大触控目标、点按看详情、双击开关、长按清零等触控适配。手机版目前只包含自动审批，不包含协议填密；且只能注入手机浏览器里的 muse.ai 网页，无法注入 Muse App。手机版适配由 [@CurelM](https://github.com/CurelM) 在 issue #1 提供。

### 方式二：Chrome 扩展（开发者模式）

1. 下载/克隆本仓库。
2. 打开 `chrome://extensions/`，开启右上角「开发者模式」。
3. 点「加载已解压的扩展程序」，选择仓库目录。
4. 扩展版本为 `8.0.9`，`content.js` 与油猴脚本主体一致。

> 扩展使用 MAIN world，无 `GM_*` 存储时填密配置与已处理记录会降级到本页 localStorage（前缀 `__muse_cred__`）；长期使用建议油猴版。

---

## 胶囊操作

| 操作 | 行为 |
| :--- | :--- |
| 左键单击胶囊 | 打开/关闭面板 |
| 按住拖拽 | 移动胶囊并保存坐标 |
| 右键单击 | 清零审批与填密计数（保留已处理卡片记录） |
| `Alt+P` | 打开/关闭面板 |
| `Esc` | 关闭面板 |

面板三个标签：**自动审批**（启用开关、审批档位、协议状态、计数）、**自动填密码**（账号密码、启用/跨会话/DOM兜底/隐身兜底开关、扫描按钮）、**日志**（自检、重置已处理卡、复制日志）。

---

## 存储键

| 键 | 位置 | 作用 |
| :--- | :--- | :--- |
| `muse_auto_approve_v7` | 页面 localStorage | 审批开关、计数、胶囊位置、审批档位 |
| `muse_rpc_cred_cfg_v2` | 油猴 GM 存储（扩展/控制台注入时回退 localStorage） | 填密账号密码与开关 |
| `muse_rpc_cred_done_v22` | 同上 | 已处理密码卡记录与跳过原因 |
| `muse_rpc_cred_stats_v1` | 同上 | 累计填密计数（刷新后保留，右键清零也同步保存） |
| `muse_rpc_cred_pos_v2` | 同上 | 旧填密胶囊位置兼容 |
| `__muse_cred__*` | 页面 localStorage（仅无 GM 时） | 填密配置本页降级存储 |

账号密码仅用于本地自动化凭据录入，不会写入日志、控制台或报错文本；日志只记录 URL 与状态。

---

## 常见问题

- **跨会话密码卡有延迟？**
  当前会话、主通道每 2.2 秒扫描；其余会话最多 30 个，每轮轮转 4 个，约十几秒覆盖全部会话。网关重连（`Gateway WebSocket reconnecting`）期间会临时失败，恢复后自动补扫。
- **卡片已写入但界面仍显示未保存？**
  日志出现 `静默成功` 即表示已通过 `credentials.capture` 写入保险库；卡片状态由服务端同步。普通 `credentials_vault` 卡片没有 `approval_id`，脚本不会调用仅适用于内联审批卡的状态回调。
- **审批计数偏大？**
  审批协议线与 DOM 兜底可能命中同一张卡，`审` 计数偶尔偏大；放行结果不受影响。

---

## 项目结构

```text
MuseAutoApprove/
├── muse-auto-approve.user.js   # 油猴脚本（v8.0.9，主交付）
├── muse-auto-approve-mobile.user.js  # 手机浏览器油猴版（经典审批 + 触控适配）
├── content.js                  # Chrome 扩展 Content Script（与油猴脚本主体一致）
├── manifest.json               # Manifest V3
├── tests/
│   └── auto-approve.test.mjs   # 元数据/同步/关键能力/安全红线测试
├── icons/                      # 扩展图标
├── assets/                     # 演示与截图素材
├── README.md / README_en.md    # 中英文说明
├── CHANGELOG.md                # 版本变更
└── LICENSE                     # MIT
```

运行测试：

```bash
node --test tests/auto-approve.test.mjs
```

---

## 已知限制

- 审批、凭据接口均为 Muse 前端内部 RPC，平台更新后可能需要同步调整。
- 跨会话填密依赖 `chat.history` 中的卡片元数据；若事件历史被截断或服务端清理，可能漏抓。
- DOM 兜底只能处理当前页面已渲染的卡片，跨未渲染会话必须走协议线。
- 脚本仅限 `muse.ai` 与 `*.muse.ai` 域名执行。

---

## 免责声明

本项目仅供个人工作流自动化研究与学习交流。使用前请自行确认符合 Muse.ai 服务条款及所在地法律法规；自动化操作可能带来账号限制、权限变化或数据变动等风险，均由使用者自行承担。凭据仅存放在本机浏览器存储中，请自行妥善保管；请勿在公开环境或共享电脑上保存真实密码。






## 交流群

插件/项目问题反馈、新版本通知、Muse 玩法与免费额度交流，进 Discord 群：[点击加入](https://discord.gg/6PrcSSQBUr) ｜ QQ 交流群：`1130324020`
