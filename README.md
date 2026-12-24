# 课藏

**在本机整理和保存你获准下载的课程资料。**

> **早期预览。** 已通过离线测试，并在真实课程验证了知识点清单和部分资源枚举。真实课程的下载与文件打开流程尚未完成端到端验证。项目按现状提供，没有固定的维护或回复时限。

需要 Node.js 22+ 和本机 Chrome 或 Edge，无需额外安装 npm 依赖。课藏使用独立的浏览器配置，由你本人登录。

## 快速开始

**开始前**，先用平时的浏览器登录智慧树，打开你想归档的课程学习页。

![智慧树 AI 智慧课程地址栏示例，图中的课程编号均为占位数字](ui/course-url-example.png)

**示例截图。** 实际使用时，请复制自己课程地址栏里的完整网址。

当前仅适配 `ai-smart-course-student-pro.zhihuishu.com` 上的智慧树「AI 智慧课程」。`studyvideoh5.zhihuishu.com` 是另一种课程页，暂未适配。页面和接口变更可能影响可用性。开始归档前，请确认平台和权利人允许下载及保存这门课的资料。

### 图形界面

Windows 用户可双击 **`start-ui.bat`** 打开课藏。

1. 粘贴复制的课程网址，点击「打开浏览器并登录」。如果独立浏览器要求登录，请在弹出的窗口里扫码。如果停在课程概览页（`/singleCourse/`），请先点开任意知识点，进入地址含 `/learnPage/` 的学习页。
2. 点击「开始枚举」。结果会按知识点保存，可以随时点击「停止检测」，并下载已经查到的资源。
3. 勾选要保存的文件，点击「下载所选文件」。可按 PPT 或视频筛选，下载后可点击「打开下载文件夹」查看结果。

界面底部的「缓存管理」可以清除独立浏览器的登录态与检测结果。选择连下载一起清除时，默认下载目录会被删除，请先检查是否有需要保留的文件。

也可以运行 `npm run ui`，或者运行 `node bin/harvest-ui.mjs --no-window` 后，在浏览器打开终端显示的本机地址。点击「退出程序」后，请手动关闭另开的课程浏览器窗口。

### 命令行

在源码目录中可直接运行 `node bin/ke-cang.mjs`，无需安装 npm 包。也可以在源码目录运行 `npm install --global .`，在终端使用 `ke-cang` 命令。

用自己复制的完整课程网址替换下面的占位地址。

```bash
# 1. 启动独立配置的浏览器并打开课程页（不会碰你日常的 Chrome）
node bin/ke-cang.mjs init --url "https://ai-smart-course-student-pro.zhihuishu.com/learnPage/<courseId>/<nodeUid>/<classId>?catalogActiveTab=personal"

# 2. 在弹出的浏览器窗口里自己扫码登录，确认回到课程页

# 3. 一条命令跑完：枚举知识点 → 逐节点收集 → 去重下载
node bin/ke-cang.mjs all
```

`init` 会将课程、知识点、班级标识和本地调试端口保存到 `data/session.json`。换课时重新运行 `init --url <新课程页>`，登录并回到新课程页后执行 `all`，或依次运行 `discover` 和 `fetch`。旧课程的资源清单和断点不会用于新课程。

## 命令参考

| 命令 | 作用 | 主要产物 |
|---|---|---|
| `init` | 启动独立浏览器并打开课程页 | `data/session.json`、`data/.browser-profile/` |
| `discover` | 重载课程页，从指定接口解析知识点树 | `data/nodes.json` |
| `fetch` | 逐个知识点 `Page.navigate`，收集资源直链并去重；每节点即时汇总，中途 Ctrl+C 后已查到的资源仍可下载 | `data/node-resources.json`、`data/resources.json` |
| `download` | 按后缀过滤、并发下载和基础完整性检查 | `data/downloads/`、`data/download-report.json` |
| `all` | 依次执行 `discover → fetch → download` | 知识点清单、资源清单、下载文件和报告 |
| `clear` | 清空登录态与检测缓存，默认保留已下载文件；`--all` 连下载文件一起删 | 删除 `data/` 内对应缓存 |

常用选项：

```bash
node bin/ke-cang.mjs download --types pptx --out ./课件      # 只下 PPT，指定输出目录
node bin/ke-cang.mjs fetch --no-resume                       # 忽略断点缓存重新收集
node bin/ke-cang.mjs init --port 9334 --browser "C:/.../chrome.exe"  # 自定义端口/浏览器
clear-cache.bat                                              # 双击清缓存（保留已下载文件）
clear-cache.bat --all                                        # 连已下载文件一起清
```

`clear` 默认保留下载目录。加上 `--all` 会删除数据目录内的 `downloads/`。数据目录默认是 `data/`，也可以用 `--data` 指定。通过 `--out` 另设且位于清理目标之外的下载目录需自行管理。清理登录态前先关闭独立课程浏览器。

下载文件名包含资源地址的摘要，以区分同名文件。旧版本下载的文件会保留，重新下载时生成带摘要的新文件名。下载响应提供强 ETag 时支持校验后续传。

## 工作原理

```
独立 Chrome profile（用户自己登录）
        │  Page.addScriptToEvaluateOnNewDocument
        ▼
页内 fetch / XHR 钩子 ──► window.__apiLog（短暂保留目标接口响应）
        │  CDP Runtime.evaluate
        ▼
discover：get-course-knowledge-dic  ──► 知识点树
        │  Page.navigate 逐个打开（不能用 router.push）
        ▼
fetch：list-knowledge-resource ──► 按 resourcesUrl 去重
        │  流式下载 + .part 续传
        ▼
download：按可用字节数与常见文件格式标记检查
```

接口响应由课程页面发起，适配器仅提取所需字段。更多实现细节与适配说明见 [`docs/EXPERIENCE.md`](docs/EXPERIENCE.md)。

## 项目结构

```
ke-cang/
├── start-ui.bat                 Windows 双击启动图形界面
├── clear-cache.bat              Windows 双击清理本地缓存（可加 --all）
├── bin/
│   ├── ke-cang.mjs              CLI 入口
│   └── harvest-ui.mjs           图形界面入口
├── ui/index.html                分步骤界面（零外部资源）
├── src/
│   ├── cdp.mjs                  极简 CDP 客户端（Node 原生 WebSocket）
│   ├── browser.mjs              跨平台浏览器探测与独立 profile 启动
│   ├── hook.js                  页内 fetch / XHR 观察钩子
│   ├── pipeline.mjs             capture / collect / 去重
│   ├── download.mjs             流式下载、Range 续传和基础完整性检查
│   ├── ui-server.mjs            本机界面服务（白名单命令）
│   ├── cache.mjs                本地缓存清理（带目录边界校验）
│   └── utils.mjs                通用工具
├── adapters/
│   └── zhihuishu-ai.mjs         智慧树 AI 智慧课程适配器
├── tests/                       node:test 单元测试
└── docs/EXPERIENCE.md           课程适配与开发笔记
```

## 适配其他平台

在 `adapters/` 下新增一个 `.mjs`。CLI 目前默认加载 `zhihuishu-ai`，可在 `bin/ke-cang.mjs` 顶部切换适配器。

```js
export const id = 'my-platform';
export const name = '平台名';
export const origin = 'https://example.com';
export const apiOrigin = 'https://api.example.com';
export const manifestApi = 'course-knowledge-tree'; // 列表接口最后一段路径
export const resourceApi = 'list-resource';          // 资源接口最后一段路径
export const parseUrl = (url) => ({ courseId, classId, nodeUid });
export const entryUrl = ({ courseId, classId, nodeUid }) => '...';
export const nodeUrl  = ({ courseId, classId, nodeUid }) => '...';
export const parseManifest  = (logText) => [{ id, name, theme, sub }];
export const parseResources = (logText) => [ /* 原始资源条目 */ ];
export const normalizeResource = (entry, node) => ({ url, name, suffix, size });
```

## 使用范围与隐私

- 仅归档本人获准下载和保存的资料。能在网页上观看课程，不代表获得了批量保存或公开分享的许可。请查看你实际使用的课程和平台条款。[智慧树用户协议](https://www.zhihuishu.com/user/protocal.html)
- 课藏是独立项目，与智慧树没有官方关联。项目的 MIT 许可证仅适用于项目源码，不授予任何课程内容的使用或分发权利。
- 工具观察课程页在登录后正常收到的指定响应，不破解付费授权、DRM 或签名，也不提供绕过访问限制的功能。遇到资源拒绝访问时，请先确认授权范围，使用平台提供的下载方式。
- 界面服务监听 `127.0.0.1` 并校验会话令牌。课程浏览器使用单独的配置目录。结束使用后请关闭该浏览器。
- 浏览器配置可能包含登录态，资源清单可能包含带凭据的下载地址，报告中也可能出现本地路径。请勿提交或分享 `data/`、任何自定义数据目录以及下载产物。工具不会将课程接口的请求头、请求正文和原始响应写入检测日志。
- 反馈问题时，请提供课藏版本、系统、Node.js 版本、复现步骤和**脱敏后的**报错。截图只保留域名和示例路径。不要贴完整课程网址、下载直链、账号信息或课件。

## 分发源码

从已审查的 Git 提交导出，或先运行 `npm pack --dry-run --ignore-scripts` 核对打包清单。直接压缩工作目录可能包含被 Git 忽略的本地缓存和浏览器配置。

## 测试

```bash
npm test
# 或
node --test tests/*.test.mjs
```

离线测试使用脱敏样例和本地模拟服务，无需安装额外 npm 包、联网或登录。测试通过只能证明这些场景正常，实际站点仍需使用获准归档的课程验证。

## 致谢与许可

早期实践参考了 [course-resource-download](https://github.com/WhatYearIsNow/course-resource-download)。

MIT License，详见 [LICENSE](LICENSE)。
