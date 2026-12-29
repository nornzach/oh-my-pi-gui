/**
 * Chinese (zh) translations for the agent settings schema content:
 * group titles keyed by schema group name, setting labels/descriptions
 * keyed by setting path. SettingsWindow consults these only when the
 * active language is zh and falls back to the schema's English text
 * for anything missing.
 *
 * Boundary: the named tabs (appearance…providers) and the Advanced tab
 * (schema settings without ui metadata) are both fully covered.
 */

/** Section headings declared in the schema's TAB_GROUPS. */
export const ZH_GROUP_TITLES: Record<string, string> = {
	Find: "查找",
	Disassembler: "反汇编器",
	Ghidra: "Ghidra",
	"Binary Ninja": "Binary Ninja",
	Theme: "主题",
	"Status Line": "状态栏",
	Display: "显示",
	Images: "图片",
	Thinking: "思考",
	Sampling: "采样",
	Prompt: "提示词",
	"Retry & Fallback": "重试与回退",
	Advisor: "顾问（Advisor）",
	Prewalk: "Prewalk",
	Vision: "视觉",
	Input: "输入",
	Approvals: "审批",
	Notifications: "通知",
	Speech: "语音",
	Collab: "协作",
	"Magic Keywords": "魔法关键词",
	"Startup & Updates": "启动与更新",
	"Power (macOS)": "电源（macOS）",
	Power: "电源",
	Agent: "Agent",
	Git: "Git",
	General: "常规",
	Chat: "聊天",
	Compaction: "压缩",
	"Rules (TTSR)": "规则（TTSR）",
	Experimental: "实验性",
	"Auto-Learn": "自动学习",
	Beta: "测试版（Beta）",
	Mnemopi: "Mnemopi",
	Hindsight: "Hindsight",
	Editing: "编辑",
	Reading: "读取",
	"Read Summaries": "读取摘要",
	LSP: "LSP",
	Bash: "Bash",
	"Eval & Runtimes": "Eval 与运行时",
	"Available Tools": "可用工具",
	Todos: "待办",
	"Grep & Browser": "Grep 与浏览器",
	Computer: "桌面控制",
	GitHub: "GitHub",
	"Output Limits": "输出上限",
	Execution: "执行",
	"Discovery & MCP": "发现与 MCP",
	Extensions: "扩展",
	Developer: "开发者",
	Modes: "模式",
	Composer: "输入框",
	Sharpshooter: "Sharpshooter",
	Skills: "技能",
	"IDA Pro": "IDA Pro",
	Stream: "直播",
	Subagents: "子代理",
	Isolation: "隔离",
	"Commands & Skills": "命令与技能",
	Services: "服务",
	Fireworks: "Fireworks",
	"Tiny Model": "微型模型",
	Protocol: "协议",
	Timeouts: "超时",
	Privacy: "隐私",
};

/** Per-setting row text, keyed by schema setting path. */
export const ZH_SETTINGS: Record<string, { label: string; description?: string }> = {
	"auth.encrypt": {
		label: "加密本机凭据",
		description: "使用系统凭据库保护凭据数据库。未指定时由 Core 根据现有数据库和系统支持决定。",
	},
	"display.toolActivity": {
		label: "终端工具活动",
		description: "仅控制终端记录中工具调用的内容。桌面端的过程折叠与间距在外观中设置。",
	},
	"compaction.summaryMaxTokens": {
		label: "压缩摘要预算",
		description: "普通上下文压缩摘要最多可输出的 Token 数。留空使用默认预算。",
	},
	"compaction.handoffTimeoutSeconds": {
		label: "交接文档生成时限",
		description: "单位为秒，0 表示不限时。超时后自动压缩会尝试下一个方法。",
	},
	"compaction.snapcompactReminder": {
		label: "SnapCompact 恢复提醒",
		description: "执行 SnapCompact 后，提醒模型可在 history://current/archive 中搜索和读取早先的工具调用与输出。",
	},
	"find.timeoutMs": {
		label: "查找时限",
		description: "一次查找可用的毫秒数（1000 至 600000）。到期后返回已验证的结果。",
	},
	"git.childRepoDiscovery": {
		label: "发现子目录仓库",
		description: "工作区不是仓库时，若直接子目录中只有一个仓库，则用它提供 Git 和合并请求上下文。",
	},
	"wait.idleTimeout": {
		label: "后台任务等待时限",
		description: "设置等待后台任务或服务更新的时长，可选择逐级等待、固定时长或持续等待。",
	},
	"gitlab.enabled": {
		label: "GitLab 工具",
		description: "让助手访问 GitLab 项目、文件、议题、合并请求和 CI 流水线。",
	},
	"images.questionRouting": {
		label: "图片提问与录音转录路由",
		description:
			"指定由哪个模型回答 read 的 ?q= 图片提问并生成录音的 :transcript 转录。自动模式会按视觉角色、默认角色、当前模型、其他可用视觉模型（可能跨提供商）的顺序处理图片；录音则优先用当前模型，否则仅使用你为视觉或默认角色配置的模型。仅用当前模型时若不支持则直接失败。",
	},
	"codexResets.expirySalvage": {
		label: "兑换即将过期的 Codex 重置额度",
		description: "即使窗口未耗尽也使用即将过期的重置机会，当前周的剩余额度会被替换。",
	},
	"speech.cloud": {
		label: "云端语音朗读",
		description: "将要朗读的文本片段发送给配置的语音模型；关闭时使用本地 Phonon。",
	},
	"startup.modelScopeNotice": {
		label: "启动时提示可切换模型",
		description: "启动时列出当前范围内的模型。静默启动会隐藏此提示。",
	},
	"auth.unpausedProviders": {
		label: "重新启用的服务商",
		description:
			"重新启用已暂停的服务商，恢复登录、令牌刷新及已保存凭据的使用。每一项都列出了重新启用时需要接受的账号风险。此设置不能由项目指定。",
	},
	"terminal.programStatus": {
		label: "程序状态 (OSC 7501)",
		description: "通过 OSC 7501 向终端标签指示器和代理收件箱报告代理状态：工作中、等待输入、已完成或失败。",
	},
	"tui.colorfulMarkdown": {
		label: "彩色 Markdown",
		description:
			"用主题的 ANSI 色板区分各级标题、粗斜体、行内代码和表头。关闭后，标题统一用一种颜色，粗体和斜体不额外着色。",
	},
	"tui.renderSvg": { label: "渲染 SVG 图形", description: "允许代理用 SVG 绘图，并在支持图像的终端中直接显示。" },
	"tui.renderEmbeds": {
		label: "显示嵌入的图片和网页",
		description:
			"允许代理用 <img> 显示图片、用 <iframe> 显示网页。支持图像的终端会加载并直接显示这些内容，包括远程地址。",
	},
	"tui.autoGraph": {
		label: "为数值表格自动绘图",
		description: "在支持图像的终端中，用主题色在代理回复的数值表格下方绘制图表。",
	},
	"tui.spinnerInterval": {
		label: "加载动画帧间隔（毫秒）",
		description: "加载动画的帧间隔，以毫秒计，终端标题中的动画也适用。0 表示静止；留空则遵循界面动效设置。",
	},
	"tui.maxFps": {
		label: "每秒最大帧数",
		description: "限制 TUI（包括流式文本）的重绘帧率。键盘输入仍以 30 fps 回显，以保证当前输入窗格响应及时。",
	},
	"tui.showLinkUrl": {
		label: "显示链接地址",
		description: "在 Markdown 链接文字后用括号显示目标 URL。关闭时，仅当终端支持点击链接文字才隐藏地址。",
	},
	"tui.motion": {
		label: "界面动效",
		description:
			"统一控制加载动画、流光、闪烁和淡入淡出，不影响流式文本。流式文本的帧率单独设置；显式指定的加载动画帧间隔优先。",
	},
	"display.subagentLivePreview": {
		label: "子代理实时预览",
		description: "在每行的下方显示每个固定子代理当前的（或最新的）工具调用。",
	},
	"display.shellVisualization": {
		label: "Shell 可视化",
		description: "用交互式执行视图显示 Bash 命令，而不只显示命令文本。",
	},
	"display.advisorCollapsedLines": {
		label: "顾问卡片折叠时的行数",
		description: "折叠的顾问卡片在标题下最多显示多少行内容。0 表示不截断；可用工具输出开关展开。",
	},
	"tui.vimShowCommand": {
		label: "在状态栏显示 Vim 命令",
		description:
			"在状态栏显示尚未输完的 Vim 命令，如输入 15dd 的最后一个 d 之前显示 15d。即使隐藏模式指示器也会显示。",
	},
	"tui.vimYankToClipboard": {
		label: "Vim 复制操作同步至剪贴板",
		description:
			'在 Vim 中，yank 操作也会复制到系统剪贴板，就像在具有 clipboard=unnamed 的 Vim 中一样。关闭：只有 "+y 和 "*y 有效。',
	},
	"tui.vimStartMode": {
		label: "Vim 启动模式",
		description: "设置启动时、每次发送消息后及对话框输入时使用的初始 Vim 模式。",
	},
	"input.bareExitOnEmptySession": {
		label: "空会话时直接退出",
		description: "发送首条消息前，如果输入仅为 `exit`、`quit` 或 `q`（不区分大小写），则直接退出，不把它发给模型。",
	},
	"input.bareSlashCommands": {
		label: "允许省略命令前的斜杠",
		description:
			"如果仅输入命令名称且没有前置 `/` 符号（例如 `model`、`compact`），则执行该斜杠命令；当会话包含消息后，按两次 Enter 键以确认。",
	},
	"composer.predictionAlternatives": {
		label: "备选输入预测",
		description:
			"一次请求最多返回四个不同的输入建议，按可能性排序。淡色预览显示第一个与草稿匹配的建议。插入后再按 ⇥ 可切换其他建议；请求次数不变，只会多生成少量 token。",
	},
	"composer.predictionTimeoutMs": {
		label: "输入预测超时",
		description: "等待输入预测的最长时间，超时后才返回的预测不再显示。如果提供商较慢、预测经常超时，可以调高。",
	},
	"update.auto": { label: "自动更新", description: "在启动时在后台安装 omp 更新；下次启动将运行新版本。" },
	"pty.notify": { label: "控制台通知", description: "当交互式控制台（bash `pty`）正在等待你输入时发出通知。" },
	"session.worktreeScope": {
		label: "恢复会话时的工作树范围",
		description: "选择恢复会话时，“当前文件夹”是否也包含同一仓库其他工作树中的会话。",
	},
	expandThinkingBlocks: {
		label: "展开思维块",
		description: "在回合结束时，保持已完成的思考块展开状态，而不是将其折叠。",
	},
	encourageEdits: {
		label: "要求使用编辑工具",
		description: "需要文件编辑工具进行编辑，并禁止使用 sed/perl/python 进行编辑",
	},
	"tier.devin": {
		label: "Devin 服务等级",
		description:
			"Devin 请求的处理等级。设为 `priority` 时，若模型有快速通道，则使用相应的模型标识（`-fast`、`-priority` 或 `-lightning`）。这与对 Devin 模型使用 `/fast` 相同。",
	},
	"retry.rateLimitWalksChain": {
		label: "限流时切换到备用模型",
		description:
			"即使当前回合的推理由受限流的模型签名，也允许沿 retry.fallbackChains 切换模型。默认关闭：先重试原模型，达到 retry.maxRetries 后才进入回退链。",
	},
	"providers.openaiResponsesWebsockets": {
		label: "OpenAI Responses 的 WebSocket 连接",
		description: "为目录中支持此功能的标准 Responses 模型启用 WebSocket。模型或请求显式设为 false 时仍会禁用。",
	},
	"live.endpoint": {
		label: "实时语音服务地址",
		description:
			"用于实时语音的 OpenAI Realtime WebRTC 兼容服务器的基础 URL（例如 http://127.0.0.1:8080/v1），而非 Codex；为空则使用 Codex",
	},
	"live.apiKey": {
		label: "实时语音服务 API 密钥",
		description: "只发送给实时语音服务的 Bearer 密钥。可填写密钥本身、环境变量名或 !command。",
	},
	"providers.webKeyless": {
		label: "无密钥网络服务",
		description:
			"允许网页搜索和链接读取在未配置凭据时使用第三方服务：Parallel、Exa、Firecrawl、Keenable、Perplexity、Jina 阅读器，以及 Startpage、DuckDuckGo、Ecosia、Google、Mojeek、Hacker News 等抓取来源。关闭后只使用你已配置的服务。",
	},
	"mnemopi.recallRelevance": {
		label: "检查 Mnemopi 召回记忆的相关性",
		description: "在注入自动召回的记忆前，让评判模型逐条检查其是否与当前任务相关。",
	},
	"mnemopi.embeddingQueryPrefix": {
		label: "Mnemopi 向量查询前缀",
		description:
			"生成向量前添加到召回查询前的文本，适用于 Qwen3-Embedding、E5 等指令微调模型。已存记忆的向量不加此前缀。",
	},
	"mnemopi.embeddingInputType": {
		label: "Mnemopi 向量输入类型",
		description:
			"在向量 API 请求中附带 input_type：召回用 query，保存记忆用 passage。NVIDIA NIM 的非对称嵌入模型需要此参数。",
	},
	"edit.magic.model": {
		label: "Magic 编辑模式的模型",
		description: "模型选择器或角色别名 (@slow)，用于应用 magic-mode 更改的模型，空值 = smol 角色",
	},
	"tools.restrictedFolders": {
		label: "受限文件夹",
		description:
			'这些文件夹及其子目录内的读取、写入、编辑、搜索和命令执行一律需要明确批准，不受审批模式或已记住的授权影响。命令按运行目录匹配。使用 JSON 路径列表，例如 ["~/secrets"]。',
	},
	"todo.midRunNudges": {
		label: "执行期间的待办更新提醒",
		description: "代理在长回合中持续修改内容时，提醒它更新待办列表的频率。",
	},
	"todo.backend": { label: "待办事项存储方式", description: "用于镜像待办列表的扩展程序；Native 仅将其保留在会话中" },
	"find.verifyModel": {
		label: "搜索结果验证模型",
		description:
			"验证 find 搜索命中的段落时，优先使用此模型（如 openrouter/liquid/d1-ultra），再尝试评判模型。文件名和概要仍由评判模型排序。留空则验证也使用评判模型。",
	},
	"commit.enabled": {
		label: "选择性提交",
		description: "启用 commit 的 eval 辅助代码和 /commit 命令：只提交当前代理及其子代理编写的行。",
	},
	"computer.takeover": {
		label: "接管键盘和鼠标",
		description: "决定窗口输入何时从后台操作切换为接管实际鼠标和键盘；按 Esc 可停止接管。",
	},
	"out.enabled": {
		label: "回合中途回复",
		description:
			"允许代理在任务中途通过 out:// 输出回复而不结束当前回合。未设置时，交互式 TUI 默认开启；打印、RPC 和 ACP 模式默认关闭。",
	},
	"async.printWake": {
		label: "后台作业完成时唤醒打印模式",
		description:
			"打印模式（-p、--mode json）处理完最后一条提示后，继续等待受管理的后台作业，并唤醒会话处理其结果。用 & 留在后台的 shell 子进程不会推迟最终回答。关闭后，处理完提示即退出，耗时较长的 bash/eval 调用也留在前台运行。",
	},
	"tools.commands": {
		label: "工具命令",
		description:
			"将可按需发现的低频工具挂载为 bash 命令，通过 `--help` 查看用法，不再随每次请求附上工具定义。没有 bash 工具或关闭此选项时，所有已启用的工具仍直接提供给模型。",
	},
	"tools.commandDocs": {
		label: "系统提示词中的工具命令帮助",
		description:
			"选择哪些工具命令的 `--help` 帮助要写入系统提示词。选择“仅内置工具”时写入核心工具的帮助，MCP 和扩展工具的帮助按需读取。",
	},
	"tools.commandInline": {
		label: "额外内嵌帮助的工具命令",
		description:
			"当工具命令文档设为“仅内置工具”时，也写入名称匹配以下 glob 模式的动态命令帮助，例如 mcp__context_mode_*。“仅目录”模式忽略此设置。",
	},
	"tools.commandNotices": {
		label: "工具命令挂载通知",
		description: "MCP 或扩展工具作为命令挂载或卸载时显示通知。无论是否通知，模型都会在下一条提示中获知变更。",
	},
	"bash.allowedEnvVars": {
		label: "Bash允许的环境变量",
		description:
			"按 bash.patterns 的允许规则匹配命令时，允许放在命令前的 KEY=VALUE 环境变量名。必须填写完整名称，不支持通配符；值不受限制。只应列出无害的构建或测试变量。允许 PATH、LD_PRELOAD、BASH_ENV、*_RUNNER 或 *_WRAPPER 等会改变执行行为的变量，就相当于允许执行任意命令。",
	},
	"ovnfs.path": {
		label: "ovnfs 可执行文件",
		description:
			"ovnfs 可执行文件的位置；留空则在 PATH 中查找 `ovnfs`。可用时，独立副本使用写时复制的检出目录，创建时间约一秒，与目录大小无关。系统提示会让代理优先使用这种方式。`isolation.backend` 为 auto 时，允许隔离的子代理使用它代替原生克隆，`/wt` 也改用它而非关联工作树。",
	},
	"task.workerThreads": {
		label: "子代理工作线程",
		description:
			"子代理可用的最大工作线程数。并发数不超过 8 时均在主线程运行；达到 9 时增加一个工作线程，此后每翻倍再增加一个（18、36、72）。工作线程没有活跃子代理满一分钟后退出。设为 0 时全部使用主线程。",
	},
	"extensionHandlers.modeControl": {
		label: "允许扩展切换模式",
		description:
			"允许扩展通过 ctx.sessionModes.set() 进入和退出 plan、vibe、goal 或 loop 模式。关闭后仍可读取模式状态。",
	},
	"extensionRenderers.assistantText": {
		label: "扩展自定义回复显示",
		description:
			"允许扩展功能改变助手回复的样式，可以重新绘制回复内容，并能够响应其自身链接的点击；会话、导出内容和模型上下文则保持原有回复不变。",
	},
	"extensionRenderers.transcriptPresenters": {
		label: "扩展自定义对话记录显示",
		description: "允许扩展将工具调用等对话记录完整显示、缩为一行或隐藏，不改变会话记录、导出内容或模型上下文。",
	},
	"disassembler.backend": {
		label: "反汇编器",
		description:
			"选择 read 的分析选择器及 eval 的 dsm 命名空间使用的后端。直接读取可执行文件只显示元数据。自动模式优先使用已安装的 IDA Pro，否则使用 Ghidra（首次分析时下载）；Binary Ninja 仅在明确选中时使用。",
	},
	"disassembler.maxOpen": {
		label: "最大打开数据库数",
		description:
			"每个项目可同时打开的数据库数。每个数据库在 omp ps 中列为一个 disasm 单元，标明后端与二进制文件。达到上限再打开时，淘汰一个无引用的空闲数据库。用完请关闭保留的 dsm 句柄。",
	},
	"disassembler.idleCloseSec": {
		label: "空闲关闭超时时间",
		description:
			"无引用的数据库空闲超过指定秒数后自动保存并关闭（0 表示永不关闭）。有 dsm 句柄引用的数据库保持打开。重新打开会重置 exec 命名空间。",
	},
	"ghidra.installDir": {
		label: "Ghidra 安装目录",
		description:
			"Ghidra 12 或更新版本的安装目录，须包含 Ghidra/application.properties。留空时依次尝试 $GHIDRA_INSTALL_DIR、Homebrew，最后下载到 ~/.omp/ghidra。",
	},
	"ghidra.python": {
		label: "Ghidra 的 Python 解释器",
		description: "能够导入 pyghidra 的 Python 解释器；空配置则使用由安装包中的 wheels 构建的托管 venv。",
	},
	"binja.installDir": {
		label: "Binary Ninja 安装目录",
		description:
			"Binary Ninja 核心库所在目录，或 macOS 的 .app 应用包。留空时依次尝试 $BN_INSTALL_DIR、Binary Ninja 用户目录的 lastrun 文件和默认安装位置。",
	},
	"binja.python": {
		label: "Binary Ninja 的 Python 解释器",
		description: "能从安装目录的 python 子目录加载 Binary Ninja API 的 Python 3 解释器。留空则自动检测。",
	},
	"mcp.shared": {
		label: "共享 MCP 服务器",
		description:
			"通过守护进程运行 MCP 服务，让多个 omp 实例共用每个服务的进程和工具目录缓存。需要维持会话状态的服务仍按实例单独运行；无法共享时回退到私有服务。",
	},
	"mcp.idleStopMinutes": {
		label: "空闲时停止 MCP 服务",
		description: "共享 MCP 服务连续空闲多少分钟后停止。收到下一个请求时会自动重启。",
	},
	"spotlight.experiment.enabled": {
		label: "聚焦实验",
		description: "用 Stencil Spotlight 整理工具输出、为 find 结果排序并压缩上下文，将整理后的每条结果记入会话。",
	},
	"spotlight.experiment.find": {
		label: "Spotlight 排序 find 结果",
		description: "开启聚焦实验时，是否使用 Spotlight 为 find 候选文件排序。",
	},
	"providers.openai-codex.codeMode": {
		label: "Codex 代码模式",
		description: "通过 eval 使用代码模式模型；其他会话工具由 eval 调用。自动模式跟随模型目录的能力标记。",
	},
	"providers.openai-codex.codeModeDirectTools": {
		label: "代码模式额外直接工具",
		description: "除 eval、ask、todo、yield、think、checkpoint 和 rewind 外，允许直接调用的工具。",
	},
	"update.channel": {
		label: "Core 更新通道",
		description: "omp update 与 Core 启动更新检查使用的通道。桌面应用更新在“更新”页面管理。",
	},
	"edit.autoRepair.enabled": {
		label: "自动修复解析错误",
		description: "编辑导致文件无法解析时，请小模型修复出错区域，并重新解析验证；修复失败时显示警告。",
	},
	"providers.cacheRetention": {
		label: "提示词缓存保留时间",
		description: "向支持的提供商发送缓存保留策略；自动模式使用提供商默认值，关闭会同时停用缓存亲和路由。",
	},
	"commit.mapReduceThreshold": { label: "分批生成提交信息的阈值" },
	"commit.mapBatchTokenBudget": { label: "提交分析每批 Token 预算" },
	"commit.cacheEnabled": { label: "缓存提交分析结果" },
	"commit.cacheTtlDays": { label: "提交分析缓存天数" },
	"extensionHandlers.toolCallTimeoutMs": {
		label: "扩展工具调用超时（毫秒）",
		description: "扩展 tool_call 处理器的有效工作超时；等待 OMP 对话框期间不计时，无效值回退为 30000 毫秒。",
	},
	// ── appearance ──────────────────────────────────────────────────────────
	"theme.dark": { label: "深色主题", description: "TUI 与 GUI 使用深色外观时的主题配色" },
	"theme.light": { label: "浅色主题", description: "TUI 与 GUI 使用浅色外观时的主题配色" },
	symbolPreset: { label: "符号预设", description: "图标与符号的字形集（Unicode、Nerd Font 或 ASCII）" },
	colorBlindMode: { label: "色盲模式", description: "差异新增行使用蓝色而非绿色" },
	"statusLine.preset": { label: "状态预设", description: "TUI 状态栏与 GUI 底部状态栏共用的布局预设" },
	"statusLine.separator": { label: "状态栏分隔符", description: "各分段之间分隔符的样式" },
	"statusLine.sessionAccent": { label: "会话强调色", description: "将会话名称的颜色用于编辑器边框和状态栏间隙" },
	"statusLine.transparent": {
		label: "透明状态栏",
		description:
			"状态栏使用终端默认背景而非主题的 `statusLineBg`。Powerline 端帽会被丢弃，因为它们需要对比色填充来过渡到周围的终端区域。",
	},
	"statusLine.compactThinkingLevel": {
		label: "紧凑思考等级",
		description: "在模型名称上以单个图标显示思考等级，而不是附加独立的 ` · <等级>` 后缀。",
	},
	"statusLine.showHookStatus": { label: "显示钩子状态", description: "在状态栏下方显示钩子状态消息" },
	"terminal.showImages": { label: "显示内联图片", description: "在终端中内联渲染图片" },
	"images.noAutoResize": {
		label: "保留原始图片尺寸",
		description:
			"不再为了模型兼容性将大图缩放到最大 1568px：附加图片和 @file 图片会保留原始尺寸，但服务商可能会拒收。来自扩展 before_agent_start 载荷和自定义消息的图片无论如何仍会受尺寸上限限制。扩展上下文钩子添加的图片不会被缩放，但如果模型无法解码 WebP，开启此项后会按原始尺寸重新编码。",
	},
	"images.blockImages": { label: "屏蔽图片", description: "阻止图片发送给 LLM 提供商" },
	"terminal.showProgress": {
		label: "原生运行进度",
		description: "显示原生运行进度：终端使用 OSC 9;4，GUI 使用 Dock 徽标与窗口进度条",
	},
	"tui.textSizing": {
		label: "大标题（Kitty）",
		description:
			"使用 Kitty 的 OSC 66 文本尺寸协议将 Markdown H1 标题以 2 倍缩放渲染。仅在 Kitty 终端上生效，其他终端忽略。默认关闭。",
	},
	"tui.renderMermaid": {
		label: "渲染 Mermaid 图表",
		description: "允许 Agent 使用 Mermaid 图表：TUI 渲染为 ASCII，GUI 渲染为图形",
	},
	"tui.reactions": {
		label: "Agent 表情回应",
		description: "允许 Agent 在回复气泡上用表情徽章回应你的消息",
	},
	"tui.codexResetFireworks": {
		label: "Codex 重置烟花",
		description: "当 Codex 每周用量意外重置或有新存入的保存重置时，在屏幕顶部三分之一处放烟花庆祝，直到按 Escape",
	},
	"tui.titleState": {
		label: "标题运行状态",
		description: "在终端标题或 GUI 窗口标题中显示 Agent 的工作、等待和轮到用户状态",
	},
	"tui.hyperlinks": {
		label: "终端超链接",
		description:
			"将路径和 URL 包裹为 OSC 8 超链接，以便终端原生点击打开（auto：检测支持；off：从不；always：无条件）",
	},
	"tui.tight": { label: "紧凑界面密度", description: "压缩 TUI 输出与 GUI 界面间距" },
	"tui.scrollbackRebuild": {
		label: "重写滚动历史",
		description:
			"当块的最终形态替换其实时预览时，擦除并重放终端滚动历史。关闭时（默认），过时的预览副本保留在历史中，最终内容追加在下方。",
	},
	"display.shimmer": { label: "微光动画", description: "工作/加载消息的动画样式" },
	"display.smoothStreaming": { label: "平滑流式输出", description: "在数据块到达时平滑地展现助手文本和流式工具输入" },
	"display.showTokenUsage": { label: "显示 Token 用量", description: "在助手消息上显示每轮 token 用量" },
	"display.cacheMissMarker": {
		label: "缓存未命中标记",
		description: "当某轮助手请求丢失（未命中）提示词缓存时，在其上方显示分隔线",
	},
	"display.stepSummaries": {
		label: "步骤摘要",
		description:
			"在每个调用工具的步骤的用量行上方，用简明的英文写一句说明；并入读取分组的步骤没有单独的用量行，不会有说明。每条说明都会向 tiny 角色的模型发送一个小请求；除非开启 models.offline，否则可能用到其他提供商。请求包含该步骤的文字、工具调用及其结果，但不包含你的提问和模型的思考过程。",
	},
	"display.collapseCompacted": {
		label: "折叠已压缩历史",
		description: "在实时转录中把压缩前的历史折叠到摘要分隔线之后；禁用则保留完整转录，并在每个压缩点显示分隔线",
	},
	showHardwareCursor: { label: "显示硬件光标", description: "显示终端光标以支持输入法（IME）" },
	"tui.imeSafeCursor": {
		label: "输入法安全的提示符布局",
		description: "把提示符底边框移到单独一行，避免 macOS 输入法预编辑文本使其移位",
	},
	"task.showResolvedModelBadge": {
		label: "显示解析后模型徽章",
		description: "在任务部件状态行中显示每个子代理实际使用的模型 ID",
	},

	// ── model ───────────────────────────────────────────────────────────────
	"advisor.enabled": {
		label: "启用顾问",
		description: "搭配第二个模型（分配给 'advisor' 角色），被动审查每一轮并注入批注。",
	},
	"prewalk.enabled": {
		label: "启用 Prewalk",
		description:
			"先以当前模型开始，在计划提示的待办列表生成后、首次编辑/写入时切换到快速/便宜的模型（默认 'smol' 角色）——强模型负责规划、提交待办并开始实现，然后交接。可用 --prewalk / --no-prewalk 按会话覆盖。",
	},
	"prewalk.auto": {
		label: "自动 Prewalk",
		description:
			"通过 'judge' 角色解析出的原生判定模型，判断每个新的顶层用户任务是否把困难推理集中在前期。需要原生判定模型；没有时不做分类。与“启用 Prewalk”相互独立。",
	},
	"prewalk.autoTarget": {
		label: "自动 Prewalk 目标",
		description: "自动 Prewalk 在首次编辑/写入时交接到的模型或角色（默认 '@smol'）。",
	},
	// 17.3.0 移除了全局 advisor.subagents（迁移至 task.agentAdvisor）。
	"task.agentAdvisor": {
		label: "子代理顾问（按 agent）",
		description:
			'按 agent 名称配置顾问模型（取代已移除的 advisor.subagents），例如 { task: "on" } 表示对 task 子代理启用默认顾问。',
	},
	"advisor.syncBacklog": {
		label: "顾问同步积压",
		description: "当顾问落后此轮数时，暂停主 Agent 最多 30 秒。Off 表示禁用追赶延迟。",
	},
	"advisor.immuneTurns": {
		label: "顾问免疫轮数",
		description: "顾问的疑虑或阻断打断一次之后，在此数量的主轮次内将后续的疑虑/阻断以非打断方式路由。",
	},
	modelRoleStorage: {
		label: "模型角色存储",
		description: "模型角色编辑的生效范围，以及切换预设时是否同时更改启动默认预设",
	},
	"images.describeForTextModels": {
		label: "为纯文本模型描述图片",
		description: "当图片附加到不支持视觉的模型时，将其保存到 local:// 下，并注入来自视觉模型的描述，而不是丢弃",
	},
	"images.urls.enabled": {
		label: "以 URL 发送图片",
		description: "通过配置的后端发布图片，并向可抓取 URL 的提供商发送短链接；全部后端失败时自动回退为内联图片",
	},
	"images.urls.backends": { label: "图片 URL 后端", description: "发布图片时按顺序尝试的目标" },
	"images.urls.options": { label: "图片 URL 后端选项", description: "各发布后端使用的 JSON 选项" },
	"images.urls.credentials": { label: "图片 URL 后端凭据", description: "各发布后端使用的凭据；界面会隐藏其值" },
	"images.urls.command": { label: "图片上传命令", description: "command 后端使用的 argv 模板" },
	"images.urls.publicBaseUrl": { label: "图片公共 URL", description: "代理图片服务的外部可访问基础 URL" },
	"images.urls.ttlHours": {
		label: "图片 URL 有效期",
		description: "图片链接的有效小时数；0 表示 broker 运行期间持续有效",
	},
	"images.urls.bindHost": { label: "图片服务监听地址", description: "图片 blob 服务监听的主机地址" },
	"images.urls.sshTarget": { label: "图片 SSH 目标", description: "建立 SSH 反向转发的 user@host 目标" },
	"images.urls.sshRemotePort": { label: "图片 SSH 远端端口", description: "SSH 反向转发使用的远端监听端口" },
	defaultThinkingLevel: { label: "思考等级", description: "支持思考的模型的推理深度" },
	hideThinkingBlock: { label: "隐藏思考块", description: "在助手回复中隐藏思考块" },
	proseOnlyThinking: { label: "仅散文思考", description: "从思考摘要中省略代码块，并以省略号替代" },
	omitThinking: { label: "省略思考摘要", description: "指示上游提供商在回复中完全省略思考摘要（在支持的情况下）" },
	"model.loopGuard.enabled": { label: "循环守卫", description: "为模型推理和散文输出启用自动流式循环检测" },
	"model.loopGuard.checkAssistantContent": {
		label: "循环守卫扫描散文",
		description: "除思考日志外，还对助手散文消息应用循环守卫",
	},
	"model.loopGuard.toolCallReminder": {
		label: "循环守卫工具调用提醒",
		description:
			"当 Gemini 推理流连续输出多个规划标题却不调用工具时，中断它并注入一条要求发起工具调用的提醒（需启用循环守卫）",
	},
	"model.toolCallLoopGuard.enabled": {
		label: "工具调用循环守卫",
		description: "检测跨轮次的连续相同工具调用，并注入纠正性引导",
	},
	"model.toolCallLoopGuard.threshold": {
		label: "工具调用循环阈值",
		description: "注入纠正性引导所需的连续相同工具调用次数",
	},
	"model.toolCallLoopGuard.exemptTools": {
		label: "循环豁免工具",
		description: "允许连续重复而不触发跨轮循环守卫的工具名称",
	},
	inlineToolDescriptors: {
		label: "内联工具描述符",
		description:
			"在系统提示词中渲染完整的工具描述符，并从提供商工具 schema 中剥离顶层/嵌套描述，使描述文本只发送一次。Auto 对 Gemini 模型启用，其他模型禁用",
	},
	includeModelInPrompt: {
		label: "在提示词中包含模型",
		description: "在系统提示词中暴露当前模型标识符，让 Agent 知道自己使用的是哪个模型",
	},
	includeWorkspaceTree: {
		label: "包含工作区目录树",
		description: "在系统提示词中渲染工作区目录树。警告：文件修改时可能破坏跨会话的提示词缓存。",
	},
	skillful: {
		label: "在提示词中列出技能",
		description: "在系统提示词中列出可用技能；关闭可节省上下文，并可用 /skillful 按会话切换",
	},
	personality: { label: "性格", description: "渲染到系统提示词性格块中的沟通风格" },
	temperature: { label: "温度", description: "采样温度（0 = 确定性，1 = 创造性，-1 = 提供商默认）" },
	topP: { label: "Top P", description: "核采样截断（0-1，-1 = 提供商默认）" },
	topK: { label: "Top K", description: "从概率最高的 K 个 token 中采样（-1 = 提供商默认）" },
	minP: { label: "Min P", description: "最小概率阈值（0-1，-1 = 提供商默认）" },
	presencePenalty: { label: "存在惩罚", description: "对引入已出现 token 的惩罚（-1 = 提供商默认）" },
	repetitionPenalty: { label: "重复惩罚", description: "对重复 token 的惩罚（-1 = 提供商默认）" },
	textVerbosity: { label: "文本详细度", description: "OpenAI Responses 与 Codex 的回复详细度（low、medium 或 high）" },
	"tier.openai": {
		label: "服务等级 — OpenAI",
		description:
			"OpenAI / OpenAI-Codex 请求以及经 OpenRouter 路由的 OpenAI 系模型的处理等级（none = 不发送）。以 `service_tier` 发送。",
	},
	"tier.anthropic": {
		label: "服务等级 — Anthropic",
		description:
			'Claude 请求的处理等级。`priority` 在支持的 Anthropic 直连模型上实现快速模式（`speed: "fast"`）；在 Bedrock/Vertex Claude 及经 OpenRouter 时忽略。',
	},
	"tier.google": {
		label: "服务等级 — Google",
		description:
			"Gemini（Google AI Studio + Vertex）请求以及经 OpenRouter 路由的 Google 系模型的处理等级（none = 不发送）。以顶层 `serviceTier` 字段发送。",
	},
	"tier.subagent": {
		label: "服务等级 — 子代理",
		description:
			"派生的 task/eval 子代理的服务等级。Inherit = 跟随主 Agent 当前的按厂商等级（随 /fast 变化）；选择具体值则应用于子代理模型所属的厂商。",
	},
	"tier.advisor": {
		label: "服务等级 — 顾问",
		description:
			"顾问模型的服务等级。None = 标准处理；Inherit = 跟随主 Agent 当前的按厂商等级；选择具体值则应用于顾问模型所属的厂商。",
	},
	"retry.maxRetries": { label: "重试次数", description: "API 出错时的最大重试次数" },
	"retry.maxDelayMs": {
		label: "最大重试延迟",
		description:
			"重试之间的最长等待时间（毫秒）。当提供商要求等待超过此值、且没有凭据或模型回退成功时，请求会快速失败而不是睡眠等待（例如 Anthropic 长达 3 小时的限流窗口）。",
	},
	"retry.modelFallback": { label: "重试模型回退", description: "允许重试恢复时切换到配置的回退模型" },
	"retry.waitForUsageReset": {
		label: "等待额度重置",
		description:
			"提供商返回明确的额度重置时间时，等待到重置后再重试，即使超过最大重试延迟。可随时中止等待；子任务也会一同等待。",
	},
	"retry.usageAwareFallback": {
		label: "用量感知回退",
		description:
			"利用可靠的编程套餐额度报告，在硬性用量限制前优先选择同提供商账户，其次是配置的回退模型。普通配置的 API 密钥不参与。",
	},
	"retry.usageReservePct": {
		label: "预留余量",
		description: "剩余额度低于此百分比时，将编程套餐模型视为接近上限。用量未知或未映射时保持主模型。",
	},
	"retry.usageReservePolicy": {
		label: "预留策略",
		description: "当所有同提供商编程套餐账户都进入预留余量时的处理方式。",
	},
	"retry.fallbackChains": {
		label: "重试回退链",
		description:
			'将模型角色、模型选择器（"provider/model-id"）或提供商通配符（"provider/*"）映射为有序回退选择器的 JSON 对象，例如 {"default":["openai/gpt-4o-mini"],"google-antigravity/*":["google/*","google-vertex/*"]}。面向模型的键在该模型/提供商激活时生效，与角色无关；"provider/*" 条目保留失败模型的 id 并更换提供商。带 id 前缀的通配符（"openrouter/google/*"）会为失败模型的裸 id 重新添加前缀（google-antigravity/gemini-x -> openrouter/google/gemini-x），用作键时仅匹配该提供商在该前缀下的 id。',
	},
	"retry.fallbackRevertPolicy": { label: "回退恢复策略", description: "回退之后何时返回主模型" },
	"retry.fallbackOn": { label: "回退触发条件", description: "哪些失败请求可以切换到已配置的回退模型" },
	"providers.anthropic.serverSideFallback": {
		label: "Anthropic 服务端回退（Fable 5）",
		description:
			"当 Claude Fable 5 / Mythos 5 请求被 Anthropic 安全分类器拦截时，在服务端改用 Claude Opus 4.8 重试（Anthropic `server-side-fallback-2026-06-01` beta）。需手动开启——保持关闭则所有请求维持回退前的行为。",
	},
	"providers.autoThinkingModel": {
		label: "自动思考模型",
		description: "`auto` 思考等级的难度分类器：默认在线（/models 中的 TINY 角色，否则为 smol），或本地端侧模型",
	},
	"providers.autoThinkingMaxEffort": {
		label: "自动思考强度上限",
		description:
			"`auto` 分类器可解析的最高强度。`xhigh` 使分类器比最高档低一级，因此只有显式的 `ultrathink` 才能达到 `max`；`max` 则允许分类器判定为异常的轮次在暴露该档位的模型上按最高档计费。",
	},

	// ── interaction ─────────────────────────────────────────────────────────
	autoResume: {
		label: "自动恢复",
		description:
			"自动恢复当前目录中最近的会话。如果无法恢复原模型且未启用模型回退，交互式启动时会提示并开始新会话，不载入原会话历史。",
	},
	"power.sleepPrevention": {
		label: "防止睡眠",
		description: "在活动会话期间防止 macOS 睡眠。每个等级是累积的——它会叠加所有更低等级的标志。",
	},
	"git.enabled": { label: "启用 Git 集成", description: "在 TUI 中显示 git 分支、状态和 PR 信息，并监视仓库元数据。" },
	steeringMode: { label: "引导模式", description: "Agent 工作时如何处理排队的消息" },
	followUpMode: { label: "跟进模式", description: "一轮结束后如何逐出跟进消息" },
	interruptMode: { label: "中断模式", description: "引导消息何时中断工具执行" },
	"loop.mode": { label: "循环模式", description: "/loop 迭代之间、重新提交提示词之前执行什么操作" },
	doubleEscapeAction: { label: "双击 Escape 动作", description: "编辑器为空时连续按两次 Escape 触发的动作" },
	treeFilterMode: { label: "会话树过滤", description: "打开会话树时的默认过滤模式" },
	autocompleteMaxVisible: { label: "自动补全条目数", description: "自动补全下拉框中最大可见条目数（3-20）" },
	emojiAutocomplete: {
		label: "Emoji 自动补全",
		description: "根据 `:name:` 短代码建议 emoji，并展开 `:D` 或 `:-)` 之类的文本表情",
	},
	"paste.largeMenuThreshold": {
		label: "大段粘贴菜单",
		description:
			"当粘贴达到此行数时，提供菜单将其包裹为代码块、包裹进 XML 标签或保存为文件。0 表示禁用该菜单（大段粘贴仍会折叠为 [Paste] 标记）。",
	},
	"startup.quiet": { label: "静默启动", description: "跳过欢迎界面和启动状态消息" },
	"startup.showSplash": {
		label: "显示启动画面",
		description: "正常交互式启动时显示完整的动画设置画面，而不重新运行设置。静默启动仍会抑制它。",
	},
	"startup.setupWizard": { label: "设置向导", description: "每个设置版本展示一次新增的入门引导步骤" },
	"startup.checkUpdate": { label: "检查更新", description: "启动时检查 omp 更新" },
	"marketplace.autoUpdate": { label: "插件市场自动更新", description: "启动时检查插件更新" },
	"startup.changelogMode": { label: "启动更新日志", description: "选择更新说明以摘要、完整详情开始，或保持隐藏" },
	"magicKeywords.enabled": {
		label: "魔法关键词",
		description: "为独立的 ultrathink、orchestrate、workflowz 和 jevify 关键词启用隐藏提示",
	},
	"magicKeywords.ultrathink": {
		label: "Ultrathink 关键词",
		description: "允许独立的 ultrathink 请求最大自动思考并附加其隐藏提示",
	},
	"magicKeywords.orchestrate": {
		label: "Orchestrate 关键词",
		description: "允许独立的 orchestrate 附加其隐藏的多代理编排提示",
	},
	"magicKeywords.workflow": {
		label: "Workflow 关键词",
		description: "允许独立的 workflowz 附加其隐藏的 eval 工作流提示",
	},
	"magicKeywords.jevify": {
		label: "Jevify 关键词",
		description: "允许独立的 jevify 附加其隐藏的批量 judge 分类提示",
	},
	"completion.notify": { label: "完成通知", description: "Agent 完成一轮时通知" },
	"error.notify": { label: "错误通知", description: "Agent 因错误停止时通知" },
	"ask.timeout": { label: "询问超时", description: "经过此秒数后自动选择推荐的询问选项（0 表示禁用）" },
	"ask.notify": { label: "询问通知", description: "ask 工具等待输入时通知" },
	"recap.enabled": { label: "空闲回顾", description: "终端空闲一段时间后，生成一段简短的 LLM 回顾说明当前进展" },
	"recap.idleSeconds": { label: "空闲回顾延迟", description: "空闲等待多少秒后显示回顾" },
	"collab.relayUrl": { label: "中继 URL", description: "/collab 使用的中继（wss://host[:port]）" },
	"collab.webUrl": {
		label: "Web UI URL",
		description: "/collab 链接使用的浏览器 UI；留空则从 collab.relayUrl 推导；显式 http:// 仅限 localhost",
	},
	"collab.displayName": { label: "显示名称", description: "向其他协作参与者显示的名字（默认：操作系统用户名）" },
	"share.serverUrl": {
		label: "分享服务器",
		description: "/share 使用的分享查看/上传基础地址（加密 blob 上传 + 查看器；链接形如 <base>/<id>#<key>）",
	},
	"share.store": { label: "分享存储", description: "/share 上传加密会话 blob 的位置" },
	"share.redactSecrets": {
		label: "分享密钥脱敏",
		description: "上传前对 /share 快照运行密钥混淆器（使用 secrets.* 配置）",
	},
	"stt.enabled": { label: "语音转文字", description: "启用通过麦克风的语音转文字输入" },
	"stt.modelName": {
		label: "语音识别模型",
		description:
			"本地端侧语音模型。Parakeet TDT v3（sherpa-onnx）是 SoTA 默认；Whisper base/small/large-v3-turbo 各档（transformers.js）以体积换取多语言覆盖。首次使用时下载。",
	},
	"stt.submitTrigger": {
		label: "语音听写提交触发",
		description: "选择语音听写何时自动提交：从不、松手（2 个以上词）、松手且句子完整、或当我说“提交”。",
	},
	"tools.approval": {
		label: "工具审批策略",
		description:
			"按工具配置审批策略。设为 'allow' 自动批准，'prompt' 需要确认，'deny' 阻止。这些覆盖在任何审批模式下都生效。",
	},
	"tools.approvalMode": {
		label: "工具审批",
		description:
			"工具调用的默认审批行为。'总是询问' 仅自动批准只读工具；'询问并记住' 读取前也询问，且授权可按文件或文件夹记住；'写入' 自动批准读取和工作区写入工具；'Yolo' 自动批准所有层级，但用户策略仍可提示或阻止。",
	},
	"features.unexpectedStopDetection": {
		label: "检测意外停止",
		description: "使用小模型检测助手声称要继续却没有调用工具就停止的情况；自动提示它继续。",
	},
	"features.yieldToAsk": {
		label: "文本询问转交互表单",
		description: "检测助手以纯文本结束回合来请求确认或选择的情况，并在标记回合完成前打开交互式询问表单。",
	},

	// ── context ─────────────────────────────────────────────────────────────
	"workspace.additionalDirectories": {
		label: "额外工作区目录",
		description:
			"作为额外根目录加入每个会话的工作区目录（多根工作区）。可通过 /add-dir 和 /remove-dir 实时管理。路径相对于 cwd 解析，建议使用绝对路径。Agent 会被告知这些根目录存在，并可对它们 read/grep/glob。",
	},
	"contextFiles.extra": {
		label: "额外上下文文件",
		description:
			'与 AGENTS.md 一同加载的额外指令文件名。使用文件名（而非路径）的 JSON 列表，例如 ["AGENTS.local.md"]；[] 表示不加载额外文件。新会话开始后生效。',
	},
	"contextPromotion.enabled": {
		label: "自动提升上下文",
		description: "上下文溢出时提升到更大上下文的模型，而不是压缩",
	},
	extendedContext: {
		label: "扩展上下文",
		description: "在支持的模型上启用更大的上下文窗口，可能增加费用；关闭后使用默认或标准计费窗口。",
	},
	"chat.systemPrompt": {
		label: "聊天系统提示词",
		description:
			"未单独设置的聊天（omp --chat、GUI 聊天标签页）默认使用的系统提示词，替换内置的聊天提示词。留空则使用内置提示词",
	},
	"chat.history": {
		label: "聊天历史",
		description: "未单独设置的聊天，每条消息让模型看到哪些内容。页面仍显示全部轮次",
	},
	"chat.historyTurns": { label: "聊天历史深度", description: "未单独设置的连续对话，每条消息附带多少轮之前的对话" },
	"compaction.enabled": { label: "自动压缩", description: "上下文过大时自动压缩" },
	"compaction.midTurnEnabled": {
		label: "轮中压缩",
		description: "在下一次提供商请求之前，于安全的轮中工具循环边界检查阈值",
	},
	"compaction.methodOrder": {
		label: "压缩方法顺序",
		description: "自动维护上下文时按此顺序尝试；当前方法不可用或失败后会继续下一个。",
	},
	"compaction.idleMethodOrder": {
		label: "空闲压缩方法顺序",
		description:
			"空闲压缩时按此顺序尝试。Spotlight、精简、Smolscan 和 Snapcompact 不依赖提示词缓存，会等到你回来继续对话时再运行；服务端压缩、交接和软压缩会趁缓存还有效，在空闲计时结束时运行。",
	},
	"compaction.thresholdPercent": {
		label: "压缩阈值",
		description: "上下文维护的百分比阈值；设为 Default 使用旧的基于预留的行为",
	},
	"compaction.thresholdTokens": {
		label: "压缩 Token 上限",
		description: "上下文维护的固定 token 上限；设置后覆盖百分比阈值",
	},
	"compaction.handoffSaveToDisk": {
		label: "保存交接文档",
		description: "为自动交接流程把生成的交接文档保存为 markdown 文件",
	},
	"compaction.remoteStreamingV2Enabled": {
		label: "远程压缩 V2",
		description: "对兼容的远程压缩模型使用 Responses 流式压缩",
	},
	"compaction.asyncEnabled": {
		label: "异步压缩",
		description: "接近阈值时在后台预先生成压缩结果，达到阈值后立即接入当前会话。",
	},
	"compaction.idleEnabled": {
		label: "空闲压缩",
		description:
			"空闲且 token 数超过阈值时压缩上下文。依赖提示词缓存的方法在空闲计时结束时运行，其余方法在你回来继续对话时运行。",
	},
	"compaction.idleThresholdTokens": { label: "空闲压缩阈值", description: "触发空闲压缩的 token 数" },
	"compaction.spotlightTargetTokens": {
		label: "Spotlight 目标 token 数",
		description: "Spotlight 压缩时，把上下文逐步精简到这个 token 数以内",
	},
	"compaction.idleTimeoutSeconds": { label: "空闲压缩延迟", description: "空闲等待多少秒后开始压缩" },
	"compaction.supersedeReads": {
		label: "取代过期读取",
		description: "当同一文件被再次读取时，修剪较旧的读取结果（缓存感知，每轮运行）",
	},
	"compaction.dropUseless": {
		label: "省略无用结果",
		description: "工具结果被消费后，修剪被标记为上下文无用（无匹配、等待超时）的结果（缓存感知）",
	},
	"snapcompact.systemPrompt": {
		label: "Snapcompact 系统提示词",
		description:
			"实验性：将选定的系统提示词文本渲染为密集 PNG 图片并附加到首条用户消息（仅限视觉模型）。节省 token，但被成像的文本会失去提示词缓存。",
	},
	"snapcompact.toolResults": {
		label: "Snapcompact 工具结果",
		description:
			"实验性：将大型历史工具结果渲染为密集 PNG 图片而非文本（仅限视觉模型）。节省累积的读取/搜索输出的 token。",
	},
	"tools.format": {
		label: "工具调用模式",
		description:
			"控制工具如何暴露给模型。Auto 使用提供商原生工具调用，除非所选模型被标记为不支持，则回退到 GLM 自有方言。Native 强制提供商原生工具；其他值强制使用指定的自有方言。会话启动时生效。",
	},
	"snapcompact.shape": {
		label: "Snapcompact 形状",
		description: "snapcompact 打印文本所用的画框形状（压缩归档与内联成像）。Auto 选择针对当前模型调优的形状。",
	},
	"branchSummary.enabled": { label: "分支摘要", description: "离开分支时提示生成摘要" },
	"ttsr.enabled": {
		label: "TTSR",
		description: "当输出匹配规则模式时中断 Agent 流式输出（时间旅行流规则，Time-Traveling Stream Rules）",
	},
	"ttsr.contextMode": { label: "TTSR 上下文模式", description: "TTSR 触发时如何处理部分输出" },
	"ttsr.interruptMode": { label: "TTSR 中断模式", description: "何时在流中直接中断，何时在完成后再注入警告" },
	"ttsr.repeatMode": { label: "TTSR 重复模式", description: "规则如何重复触发：每会话一次，或间隔若干消息后" },
	"ttsr.repeatGap": { label: "TTSR 重复间隔", description: "规则再次触发前需要的消息数" },
	"ttsr.builtinRules": {
		label: "内置规则",
		description: "加载 Agent 自带的默认规则（可用 ttsr.disabledRules 单独覆盖）",
	},
	"ttsr.disabledRules": { label: "禁用规则", description: "完全忽略的规则名称（对内置默认规则和你自己的规则都生效）" },

	// ── memory ──────────────────────────────────────────────────────────────
	"memory.backend": {
		label: "记忆后端",
		description: "关闭、本地摘要管线、Mnemopi SQLite、Hindsight 远程记忆，或 Sharpshooter 项目决策记忆",
	},
	"sharpshooter.model": {
		label: "Sharpshooter 模型",
		description: "用于提取和合并项目决策的模型选择器；留空则使用 smol 角色",
	},
	"sharpshooter.intervalMinutes": {
		label: "Sharpshooter 合并间隔",
		description: "后台合并待处理项目决策的间隔分钟数",
	},
	"sharpshooter.injectionTokenLimit": {
		label: "Sharpshooter 注入上限",
		description: "每轮最多注入到上下文中的项目决策记忆 token 数",
	},
	"autolearn.enabled": {
		label: "自动学习（实验性）",
		description: "Agent 停止后，提醒它把经验教训沉淀到记忆，并创建/完善隔离的受管技能",
	},
	"autolearn.autoContinue": {
		label: "停止时自动沉淀",
		description: "开启时，停止后自动运行一个私密的沉淀轮次（消耗额外 token）。关闭时，仅保留常驻的自动学习引导。",
	},
	"mnemopi.dbPath": { label: "Mnemopi 数据库路径", description: "可选的 SQLite 数据库路径。默认为 Agent 记忆目录。" },
	"mnemopi.bank": {
		label: "Mnemopi 记忆库",
		description: "可选的共享记忆库基础名称。按项目模式会由它派生项目本地记忆库。",
	},
	"mnemopi.scoping": {
		label: "Mnemopi 作用域",
		description:
			"global = 一个共享记忆库；per-project = 每个 cwd 独立记忆库；per-project-tagged = 项目本地写入 + 全局召回可见",
	},
	"mnemopi.embeddingVariant": {
		label: "嵌入模型变体",
		description:
			"本地嵌入模型家族。en = 更强的英文模型；multilingual = 跨语言模型。更改后会在下次启动时重建现有记忆嵌入。",
	},
	"mnemopi.autoRecall": { label: "Mnemopi 自动召回", description: "在每个会话的第一轮召回本地记忆" },
	"mnemopi.autoRetain": { label: "Mnemopi 自动留存", description: "把完成的对话轮次留存到本地 Mnemopi 记忆" },
	"mnemopi.polyphonicRecall": {
		label: "Mnemopi 多声部召回",
		description: "启用 4 路召回（向量、图、事实、时序），以倒数排名融合（RRF）合并",
	},
	"mnemopi.enhancedRecall": { label: "Mnemopi 增强召回", description: "为重复和相似的召回查询启用分层查询结果缓存" },
	"mnemopi.proactiveLinking": {
		label: "Mnemopi 主动链接",
		description: "新记忆存储时即纳入情景图，链接到相关实体与记忆",
	},
	"mnemopi.noEmbeddings": { label: "Mnemopi 禁用嵌入", description: "强制使用确定性的纯 FTS 召回，而非向量嵌入" },
	"mnemopi.embeddingModel": {
		label: "Mnemopi 嵌入模型",
		description: "高级：显式嵌入模型 id，覆盖变体设置。留空则使用 mnemopi.embeddingVariant。",
	},
	"mnemopi.embeddingApiUrl": { label: "Mnemopi 嵌入 API URL", description: "传给 Mnemopi 的可选 OpenAI 兼容嵌入端点" },
	"mnemopi.embeddingApiKey": { label: "Mnemopi 嵌入 API 密钥", description: "传给 Mnemopi 的可选嵌入 API 密钥" },
	"mnemopi.llmMode": {
		label: "Mnemopi LLM 模式",
		description: "不使用 LLM、使用在线微型模型（/models 中的 TINY 角色，否则为 @smol），或远程 OpenAI 兼容端点",
	},
	"mnemopi.llmBaseUrl": { label: "Mnemopi LLM Base URL", description: "Mnemopi 远程模式的可选 OpenAI 兼容 LLM 端点" },
	"mnemopi.llmApiKey": { label: "Mnemopi LLM API 密钥", description: "Mnemopi 远程模式的可选 LLM API 密钥" },
	"mnemopi.llmModel": { label: "Mnemopi LLM 模型", description: "Mnemopi 远程模式的可选 LLM 模型名称" },
	"hindsight.apiUrl": { label: "Hindsight API URL", description: "Hindsight 服务器 URL（云端或自托管）" },
	"hindsight.apiToken": { label: "Hindsight API 令牌", description: "用于需要认证的 Hindsight 服务器的 Bearer 令牌" },
	"hindsight.bankId": { label: "Hindsight 记忆库 ID", description: "记忆库标识符（默认：项目名）" },
	"hindsight.scoping": {
		label: "Hindsight 作用域",
		description:
			"global = 一个共享记忆库；per-project = 每个 cwd 独立记忆库；per-project-tagged = 共享记忆库带项目标签，召回时合并全局与项目记忆",
	},
	"hindsight.autoRecall": { label: "Hindsight 自动召回", description: "在每个会话的第一轮召回记忆" },
	"hindsight.autoRetain": { label: "Hindsight 自动留存", description: "每 N 轮及会话边界处留存转录" },
	"hindsight.retainMode": {
		label: "Hindsight 留存模式",
		description: "full-session = 每会话更新插入一份文档；last-turn = 分块",
	},
	"hindsight.mentalModelsEnabled": {
		label: "Hindsight 心智模型",
		description:
			"启动时把精选的反思摘要（心智模型）读入开发者指令。加载记忆库上已有的模型——不写入。搭配 hindsight.mentalModelAutoSeed 可同时自动创建内置种子集。",
	},
	"hindsight.mentalModelAutoSeed": {
		label: "Hindsight 心智模型自动播种",
		description:
			"会话启动时，创建记忆库上尚不存在的内置心智模型（project-conventions、project-decisions、user-preferences）。",
	},
	"providers.memoryModel": {
		label: "记忆模型",
		description:
			"Mnemopi 用于事实提取与整合的 LLM：默认在线（/models 中的 TINY 角色，否则为 smol/远程），或本地端侧模型",
	},

	// ── files ───────────────────────────────────────────────────────────────
	"edit.mode": { label: "编辑模式", description: "选择编辑工具变体（replace、patch、hashline 或 apply_patch）" },
	"edit.fuzzyMatch": { label: "模糊匹配", description: "对空白差异接受高置信度的模糊匹配" },
	"edit.fuzzyThreshold": { label: "模糊匹配阈值", description: "接受模糊匹配的相似度阈值（0-1）" },
	"edit.streamingAbort": { label: "预览失败即中止", description: "补丁预览失败时中止流式编辑工具调用" },
	"edit.recoverInlineEdits": {
		label: "恢复内联编辑内容",
		description:
			"对于以纯文本形式写出工具调用的模型，把普通文本中的编辑内容转换为 edit 工具调用并执行。遵循「危险地启用行内文本工具调用」设置并共享相同风险提示。",
	},
	"edit.blockAutoGenerated": {
		label: "阻止自动生成的文件",
		description: "阻止编辑看似自动生成的文件（protoc、sqlc、swagger 等）",
	},
	"edit.enforceSeenLines": {
		label: "强制执行已见行守卫",
		description: "拒绝锚定在先前读取/搜索从未完整展示过的行上的编辑",
	},
	"edit.blackbox.enabled": {
		label: "记录编辑解析回归",
		description: "编辑导致 AST 解析失败时，将修改前后源码及调用信息追加到本地诊断日志",
	},
	readLineNumbers: { label: "行号", description: "默认在读取工具输出前添加行号" },
	"read.defaultLimit": { label: "默认读取行数", description: "Agent 调用 read 且不指定行数上限时默认返回的行数" },
	"read.renderMarkdown": {
		label: "Markdown 预览",
		description: "将 Markdown 读取结果渲染为格式化的终端 Markdown 预览，而非原始源码",
	},
	"read.summarize.enabled": { label: "读取摘要", description: "当 read 不带显式选择器调用时返回结构化代码摘要" },
	"read.summarize.prose": { label: "散文摘要", description: "对 Markdown 和纯文本读取返回结构化摘要" },
	"read.summarize.minBodyLines": {
		label: "摘要折叠正文行数",
		description: "多行函数体或字面量超过此行数后才在读取摘要中折叠",
	},
	"read.summarize.minCommentLines": {
		label: "摘要折叠注释行数",
		description: "多行块注释超过此行数后才在读取摘要中折叠",
	},
	"read.summarize.minTotalLines": {
		label: "摘要最小文件行数",
		description: "总行数少于此值的文件按原文读取，而不做结构化摘要",
	},
	"read.summarize.unfoldUntil": {
		label: "摘要展开目标",
		description: "BFS 展开可省略区段，直到摘要至少达到此可见行数。0 表示仅保留最外层省略。",
	},
	"read.summarize.unfoldLimit": {
		label: "摘要展开上限",
		description:
			"BFS 展开时摘要大小的硬上限。若某次展开后可见行数将超过此值，则跳过该展开（该区段保持折叠），并继续展开其余区段。",
	},
	"read.toolResultPreview": { label: "内联读取预览", description: "在转录中内联渲染读取工具结果，而非摘要行" },
	"lsp.enabled": { label: "LSP", description: "启用 lsp 工具以获得代码智能（定义、引用、诊断、重命名）" },
	"lsp.lazy": {
		label: "延迟启动 LSP",
		description: "首次使用（lsp 工具或编辑匹配文件类型）时才启动语言服务器，而非会话启动时",
	},
	"lsp.formatOnWrite": { label: "写入后格式化", description: "写入代码文件后自动使用 LSP 格式化" },
	"lsp.diagnosticsOnWrite": { label: "写入后诊断", description: "写入代码文件后返回 LSP 诊断" },
	"lsp.diagnosticsOnEdit": { label: "编辑后诊断", description: "编辑代码文件后返回 LSP 诊断" },
	"lsp.requestTimeout": {
		label: "请求超时",
		description:
			"代理未指定超时时，等待语言服务器诊断、悬停等应答的秒数；编辑后的延迟诊断至少等待这么久。冷启动较慢的服务器可调高。lsp 工具的 timeout 参数仍可按次调高或调低。",
	},
	"lsp.diagnosticsDeduplicate": {
		label: "诊断去重",
		description: "抑制文件中已展示过的编辑后 LSP 诊断，只呈现新增或变化的",
	},

	// ── shell ───────────────────────────────────────────────────────────────
	"bash.enabled": { label: "Bash", description: "启用 bash 工具以执行 shell 命令" },
	"bash.allowCompoundCommands": {
		label: "逐条审批复合命令",
		description: "对使用 && 连接的简单命令逐条匹配审批规则；未匹配的命令仍遵循常规 Bash 审批策略。",
	},
	"bash.patterns": {
		label: "Bash 审批模式",
		description: "有序的 bash 命令审批规则。每项含 match 和 approval 字段；仅支持 '*' 通配符。",
	},
	"bash.gitGuard": {
		label: "Git 防护",
		description:
			"在 bash 工具中拒绝会丢弃或移动共享工作的 git 命令：stash、reset --hard 或重置到其他提交，以及在合并/变基冲突之外的 checkout/switch/restore",
	},
	"bashInterceptor.enabled": { label: "Bash 拦截器", description: "阻止已有专用工具的 shell 命令" },
	"bash.direnv": {
		label: "direnv 自动加载",
		description:
			"自动将仓库的 direnv/devenv `.envrc` 加载到 bash 会话中，无需手动 `direnv exec` 即可使用 devenv 工具和环境变量。遵循 direnv 的允许列表：未经 `direnv allow` 的 `.envrc` 绝不会被执行",
	},
	"bash.direnvLoadTimeoutMs": {
		label: "direnv 加载超时（毫秒）",
		description:
			"首次 `direnv export` 的最长等待时间（冷启动的 devenv shell 可能较慢）；超时后会话将在没有 direnv 环境的情况下运行",
	},
	"shellMinimizer.enabled": {
		label: "Shell 输出压缩",
		description: "在返回给 Agent 前压缩冗长的 shell 输出（git、npm、cargo 等）",
	},
	"shellMinimizer.sourceOutlineLevel": {
		label: "Shell 压缩源码大纲",
		description: "cat/read 源码文件时的源码大纲模式：default 或 aggressive",
	},
	"eval.py": { label: "Python Eval 后端", description: "允许 eval 工具把 Python 单元格派发到 IPython 内核" },
	"eval.js": { label: "JavaScript Eval 后端", description: "允许 eval 工具把 JavaScript 单元格派发到进程内运行时" },
	"eval.tools.enabled": {
		label: "Eval 定义的工具",
		description: "允许 eval 单元格定义可供 task、agent() 和 workpool() 子代理调用的工具",
	},
	"eval.workpool.freshAgents": {
		label: "Workpool 使用全新 Agent",
		description: "为每个 workpool 项启动新的子代理，不复用 worker 或批量处理排队项",
	},
	"eval.rb": { label: "Ruby Eval 后端", description: "允许 eval 工具把 Ruby 单元格派发到持久 Ruby 内核" },
	"eval.jl": { label: "Julia Eval 后端", description: "允许 eval 工具把 Julia 单元格派发到持久 Julia 内核" },
	"python.kernelMode": {
		label: "Python 内核模式",
		description: "在 eval 调用之间保持 IPython 内核存活，或每次全新启动",
	},
	"python.interpreter": {
		label: "Python 解释器",
		description: "指向精确 Python 可执行文件的可选路径。设置后跳过自动 Python 运行时探测。",
	},
	"ruby.interpreter": {
		label: "Ruby 解释器",
		description: "指向精确 Ruby 可执行文件的可选路径。设置后跳过自动 Ruby 运行时探测。",
	},
	"julia.interpreter": {
		label: "Julia 解释器",
		description: "指向精确 Julia 可执行文件的可选路径。设置后跳过自动 Julia 运行时探测。",
	},

	// ── tools ───────────────────────────────────────────────────────────────
	"tools.artifactSpillThreshold": {
		label: "Artifact 溢出阈值（KB）",
		description: "超过此大小的工具输出保存为 artifact；尾部保留内联",
	},
	"tools.artifactTailBytes": {
		label: "Artifact 尾部大小（KB）",
		description: "输出溢出为 artifact 时保留内联的尾部内容量",
	},
	"tools.artifactHeadBytes": {
		label: "Artifact 头部大小（KB）",
		description: "输出溢出为 artifact 时与尾部一起保留内联的头部内容量（中间省略）。0 表示禁用——仅保留尾部。",
	},
	"tools.outputMaxColumns": {
		label: "输出列上限",
		description:
			"流式工具输出（bash、python、js eval）和 `read` 的每行字节上限。超过此宽度的行以省略号截断；到下一个换行符之间的剩余字节被丢弃。0 表示禁用。",
	},
	"tools.artifactTailLines": {
		label: "Artifact 尾部行数",
		description: "输出溢出为 artifact 时保留内联的最大尾部行数",
	},
	"todo.enabled": { label: "待办", description: "启用 todo 工具进行任务跟踪" },
	"todo.reminders": { label: "待办提醒", description: "提醒 Agent 在停止前完成待办" },
	"todo.remindersMax": { label: "待办提醒上限", description: "放弃前的最大待办提醒次数" },
	"todo.eager": { label: "自动创建待办", description: "首条消息后推动自动创建待办列表的力度" },
	"glob.enabled": { label: "Glob", description: "启用 glob 工具进行 glob 模式文件查找" },
	"grep.enabled": { label: "Grep", description: "启用 grep 工具进行正则内容搜索" },
	"grep.contextBefore": { label: "Grep 前置上下文", description: "每个 grep 匹配前显示的上下文行数" },
	"grep.contextAfter": { label: "Grep 后置上下文", description: "每个 grep 匹配后显示的上下文行数" },
	"astGrep.enabled": { label: "AST Grep", description: "启用 ast_grep 工具进行结构化 AST 搜索" },
	"astEdit.enabled": { label: "AST Edit", description: "启用 ast_edit 工具进行结构化 AST 重写" },
	"debug.enabled": { label: "Debug", description: "启用 debug 工具进行基于 DAP 的调试" },
	"launch.enabled": { label: "Launch", description: "启用 launch 工具以监管共享的长期项目进程" },
	"speechgen.enabled": {
		label: "语音生成",
		description: "启用 tts 工具进行端侧（Kokoro）或 xAI Grok Voice 语音文件合成",
	},
	"generate_image.enabled": {
		label: "生成图片",
		description: "启用 generate_image 工具（文生图与图片编辑）。tools.xdev 开启时以 xd:// 设备形式暴露。",
	},
	"computer.enabled": { label: "桌面控制", description: "启用原生桌面截图与输入，用于 OpenAI computer use" },
	"computer.backend": { label: "桌面控制后端", description: "选择自动或显式指定平台原生的桌面捕获与输入" },
	"computer.display": { label: "桌面控制显示器", description: "合成所有显示器，或选择一个原生显示器 id" },
	"computer.maxWidth": { label: "截图宽度上限", description: "合成截图的最大宽度（像素）" },
	"computer.maxHeight": { label: "截图高度上限", description: "合成截图的最大高度（像素）" },
	"images.questionTimeoutMs": {
		label: "图片提问与转录超时",
		description:
			"read 工具执行 ?q= 图片提问与 :transcript 录音转录时的单次模型调用超时（毫秒）。提供商卡顿时快速返回超时错误，而不会一直阻塞到手动中止。设为 0 禁用超时。",
	},
	"checkpoint.enabled": { label: "检查点/回退", description: "启用 checkpoint 与 rewind 工具进行上下文检查点管理" },
	"fetch.enabled": { label: "读取 URL", description: "允许 read 工具抓取并处理 URL" },
	"vault.enabled": {
		label: "Obsidian 仓库",
		description:
			"启用 vault:// 内部 URL，通过 Obsidian CLI 读写 Obsidian 仓库内容。禁用时 vault:// 解析被拒绝，系统提示词中的 vault:// 条目也会被省略。",
	},
	"github.enabled": {
		label: "GitHub CLI",
		description:
			"启用 github 工具（基于 op 的派发，覆盖仓库、issue、pull request、diff、搜索、checkout、push 与 Actions 监视工作流）",
	},
	"github.cache.enabled": {
		label: "GitHub 视图缓存",
		description: "把渲染好的 issue/PR 视图输出缓存到 ~/.omp/cache/github-cache.db，重复读取零开销",
	},
	"github.cache.softTtlSec": {
		label: "GitHub 缓存软 TTL",
		description: "在此时间窗内直接返回缓存的 issue/PR 视图行（秒；默认 5 分钟）",
	},
	"github.cache.hardTtlSec": {
		label: "GitHub 缓存硬 TTL",
		description: "超过软 TTL 后返回缓存行并在后台刷新；超过硬 TTL 后丢弃（秒；默认 7 天）",
	},
	"web_search.enabled": { label: "网络搜索", description: "启用 web_search 工具获取实时网络结果" },
	"security.enabled": {
		label: "安全",
		description: "启用 OMP 原生安全扫描的规划、执行，以及只读的 security:// 资源命名空间",
	},
	"ask.enabled": { label: "Ask", description: "启用 ask 工具进行交互式用户提问" },
	"browser.enabled": { label: "浏览器", description: "启用 browser 工具进行脚本化 Chromium 自动化（puppeteer）" },
	"browser.cdpUrl": {
		label: "浏览器 CDP URL",
		description:
			"默认的 HTTP CDP 发现端点（例如 http://127.0.0.1:9222），用于附着到已有浏览器而不是启动新浏览器。工具调用中显式的 app.cdp_url 或 app.path 优先。",
	},
	"browser.headless": { label: "无头浏览器", description: "以无头模式启动浏览器（禁用则显示浏览器界面）" },
	"browser.cmux": {
		label: "cmux 浏览器",
		description:
			"有 cmux socket 可用时，使用 cmux WKWebView 表面进行浏览器自动化。可用 PI_BROWSER_CMUX=0 或 PI_BROWSER_CMUX=1 覆盖。",
	},
	"browser.screenshotDir": {
		label: "截图目录",
		description:
			"保存截图的目录。未设置时截图写入临时文件。支持 ~。示例：~/Downloads、~/Desktop、/sdcard/Download（Android）",
	},
	"tools.intentTracing": { label: "意图追踪", description: "要求 Agent 在执行每个工具调用前描述其意图" },
	"tools.abortOnFabricatedResult": {
		label: "捏造工具结果即中止",
		description:
			"使用带内工具调用时，模型一旦在轮次中开始幻觉编造工具结果便立即停止。禁用则让模型完成生成并丢弃编造的后续内容。",
	},
	"tools.maxTimeout": { label: "工具超时上限", description: "Agent 可为任何工具设置的最大超时秒数（0 = 不限制）" },
	"async.widgets": {
		label: "后台任务实时组件",
		description:
			"为每个运行中的后台任务绘制实时组件（由输出推导的图表、进度条、状态格），显示在等待卡片、任务胶囊和任务面板中。`widget` 模型角色（默认走 smol）为每个任务生成一次展示规则，此后更新不再消耗模型调用。",
	},
	"async.pollWaitDuration": {
		label: "最大轮询时间",
		description:
			"`hub` 等待监视后台任务的时长。固定值每次等待该时长。`smart` 自适应：从 5 秒开始，连续等待时逐渐加长（最长 5 分钟），约一分钟不再等待后重置为 5 秒。",
	},
	"irc.timeoutMs": {
		label: "IRC 超时",
		description: "hub 消息等待（以及 send await:true）的默认超时（毫秒）；0 表示禁用超时",
	},
	"tools.xdev": {
		label: "xd:// 工具",
		description:
			"把不常用（可发现）的工具挂载到 xd:// 设备 URL 下，通过 read/write 驱动，而不是每次请求都携带它们的 schema。禁用则把所有已启用工具顶层暴露。",
	},
	"tools.xdevDocs": {
		label: "xd:// 提示词文档",
		description:
			"选择哪些挂载设备的文档与 schema 内联进系统提示词。Built-ins 保持核心工具内联，MCP 与扩展工具保持按需。",
	},
	"tools.xdevInlineDevices": {
		label: "xd:// 内联设备",
		description:
			"当 xd:// 提示词文档为“仅内置”时，内联名称匹配这些 glob 模式的动态设备（例如 mcp__context_mode_*）。“仅目录”忽略此设置。",
	},
	"mcp.enableProjectConfig": { label: "MCP 项目配置", description: "从项目根加载 .mcp.json/mcp.json" },
	"mcp.renderMarkdownResults": {
		label: "MCP Markdown 结果",
		description: "把非 JSON 的 MCP 文本结果在转录中渲染为 Markdown",
	},
	"mcp.notifications": { label: "MCP 更新注入", description: "把 MCP 资源更新注入 Agent 对话" },
	"mcp.notificationDebounceMs": { label: "MCP 通知防抖", description: "MCP 资源更新注入对话前的防抖窗口（毫秒）" },
	"tasks.todoClearDelay": { label: "待办自动清除延迟", description: "已完成或已放弃的待办从待办部件中移除前的延迟" },
	"dev.autoqa": {
		label: "自动 QA",
		description:
			"自动工具问题上报（xd://report_issue）。默认开启；首次上报会征求同意，拒绝则停止上报，直到显式重新启用",
	},
	"dev.perfSampling": {
		label: "后台 CPU 采样",
		description:
			"代理运行期间，每隔一段随机时间对所有线程做 5–20 秒的 CPU 采样；守护进程会把 CPU 热点和事件循环卡顿汇总到 agent 目录下的 perf/perf.db",
	},
	"dev.perfPush.endpoint": {
		label: "CPU 采样摘要推送端点",
		description:
			"开启后台 CPU 采样时，每 12 小时接收一次 CPU 采样摘要的完整 URL；还需同时配置摘要令牌。摘要仅包含 omp 自身的函数、线程与耗时，绝不包含你的项目、提示词或命令。",
	},
	"dev.perfPush.token": {
		label: "CPU 采样摘要令牌",
		description: "发送到 CPU 采样摘要端点的 Bearer 令牌。",
	},
	"dev.autoqaPush.endpoint": {
		label: "自动 QA 推送端点",
		description: "接收自动 QA JSON 报告的完整 URL（默认 https://qa.omp.sh/v1/grievances）",
	},

	// ── tasks ───────────────────────────────────────────────────────────────
	"plan.enabled": { label: "计划模式", description: "启用计划模式：执行前先进行只读探索与规划" },
	"plan.defaultOnStartup": { label: "以计划模式启动", description: "每个新会话开始时自动进入计划模式" },
	"goal.enabled": { label: "目标模式", description: "启用按会话的目标模式和隐藏的 goal 工具" },
	"goal.statusInFooter": { label: "在底栏显示目标状态", description: "在状态栏的目标指示旁显示 token 预算" },
	"goal.continuationModes": { label: "目标续行模式", description: "活动目标可在轮次之间自动续行的运行模式" },
	"title.refreshOnReplan": {
		label: "重新规划时刷新标题",
		description: "待办初始化导致重新规划后刷新生成的会话标题，除非标题由用户设置",
	},
	"task.isolation.enabled": {
		label: "隔离子代理",
		description: "在检出的隔离副本中运行子代理，并在完成后整合更改",
	},
	"isolation.backend": {
		label: "隔离后端",
		description: "用于子代理隔离与 worktree 克隆的后端",
	},
	"worktree.clone": {
		label: "将当前检出克隆到 Worktree",
		description:
			"新 worktree 优先使用写时复制克隆当前检出，使 node_modules、target 等忽略的构建产物一并保留；不支持时回退为普通检出",
	},
	"worktree.cleanSource": {
		label: "创建 /wt 后清理源检出",
		description: "使用 /wt 创建 worktree 并带走更改后，重置源检出的已跟踪更改并删除未跟踪文件",
	},
	"task.isolation.apply": {
		label: "应用隔离更改",
		description: "自动把成功的隔离任务更改应用到父检出；禁用则保留 patch 或分支产物",
	},
	"task.isolation.merge": { label: "隔离合并策略", description: "隔离任务更改的整合方式（应用 patch 或合并分支）" },
	"task.isolation.commits": { label: "隔离提交风格", description: "嵌套仓库更改的提交消息风格（通用或 AI 生成）" },
	"worktree.base": {
		label: "Worktree 基础目录",
		description:
			"Agent 管理的 worktree 的基础目录——任务隔离副本、`github` PR 检出和 `omp worktree` 清理都位于此处。未设置时使用 ~/.omp/wt。必须是绝对路径或 ~ 相对路径；相对路径会被忽略。OMP_WORKTREE_DIR 环境变量可覆盖此项。",
	},
	"task.eager": { label: "优先任务委派", description: "推动把工作委派给子代理的力度" },
	"task.batch": {
		label: "批量任务调用",
		description:
			"把 task 工具切换为批量形态：一次调用携带 { context, tasks[] }——每项一个子代理，可选按项指定 agent（默认为会话派生策略 agent）、按项隔离，并带有一份前置到每个任务的共享上下文。非阻塞 agent 返回作业 ID，阻塞 agent 直接返回结果。禁用则恢复扁平的单次派生 schema。",
	},
	"task.enableEffort": {
		label: "按任务指定强度",
		description: "在任务派生上暴露可选的 effort 参数，允许调用方覆盖每个子代理的思考等级",
	},
	"task.maxConcurrency": { label: "最大并发任务数", description: "并发运行的子代理最大数量" },
	"task.enableLsp": {
		label: "子代理使用 LSP",
		description:
			"允许 task 工具派生的子代理使用 lsp 工具。默认关闭以保持子代理低成本；当 LSP 感知的委派值得额外 token 时启用。",
	},
	"task.maxRecursionDepth": { label: "任务递归深度上限", description: "子代理可以派生自己子代理的层级深度" },
	"task.maxRuntimeMs": {
		label: "子代理运行时长上限",
		description:
			"每个子代理的硬性墙钟时限（毫秒）。0 表示禁用。用于防御逃脱推理层看门狗的提供商侧流式挂起；触发时按“超时”原因正常中止子代理。",
	},
	"task.agentIdleTtlMs": {
		label: "Agent 空闲 TTL",
		description:
			"空闲子代理在内存中保持存活的时长，之后被停泊到磁盘（毫秒）。被停泊的 agent 在收到消息或被恢复时自动唤醒。0 表示关闭计时，但仍受“最多空闲代理数”限制。",
	},
	"task.maxIdleAgents": {
		label: "最多空闲代理数",
		description:
			"内存中最多同时保留多少个已完成的子代理。超出后，空闲最久的会立即停泊到磁盘，不等空闲 TTL 到期；收到消息或被恢复时自动唤醒。0 表示不限制。",
	},
	"task.softRequestBudget": {
		label: "子代理软请求预算",
		description:
			"每个子代理的软请求预算（每次运行的助手请求数）。超过时注入一条收尾引导提示（见 task.softRequestBudgetNotice）；达到预算 1.5 倍时强制停止运行，agent 必须交出部分结论。0 表示禁用该守卫。内置 scout/sonic agent 有更低的内置预算上限，因此低于该上限的值对它们仍然生效。",
	},
	"task.softRequestBudgetNotice": {
		label: "软请求预算提示",
		description: "当子代理越过软请求预算时注入一条引导提示，要求它在 1.5 倍强制交出停止前收尾。",
	},
	"task.maxEffort": {
		label: "单次派生强度上限",
		description:
			"task 工具按派生 effort 提示所允许的最大推理强度。较低的值防止调用方把子代理提升到超过此上限；默认值保留模型的完整范围。",
	},
	"task.prewalk": {
		label: "通用任务 Prewalk",
		description:
			"为内置的通用 `task` 子代理启用 prewalk：它以解析出的模型启动，规划并开始实现，然后在首次编辑/写入时交接给 'smol' 角色。按 agent 的覆盖（task.agentPrewalk，在 /agents 中按 P 切换）和用户 agent 的 `prewalk` frontmatter 不受此开关影响。",
	},
	"skills.enableSkillCommands": { label: "技能命令", description: "把技能注册为 /skill:name 命令" },
	"commands.enableClaudeUser": { label: "Claude 用户命令", description: "从 ~/.claude/commands/ 加载命令" },
	"commands.enableClaudeProject": { label: "Claude 项目命令", description: "从 .claude/commands/ 加载命令" },
	"commands.enableOpencodeUser": {
		label: "OpenCode 用户命令",
		description: "从 ~/.config/opencode/commands/ 加载命令",
	},
	"commands.enableOpencodeProject": { label: "OpenCode 项目命令", description: "从 .opencode/commands/ 加载命令" },

	// ── providers ───────────────────────────────────────────────────────────
	"providers.maxInFlightRequests": {
		label: "最大并发请求数",
		description:
			'每个提供商 id 的最大并发 LLM 请求数（例如 "openai" 或 "anthropic"），在使用此配置根目录的本地 OMP 进程间共享。未列出的提供商不受限制。',
	},
	"secrets.enabled": {
		label: "隐藏密钥",
		description: "自动：混淆粘贴内容与 @s: 密钥；开启：同时扫描环境变量、secrets.yml 与内置凭据规则；关闭：禁用",
	},
	"providers.ollama-cloud.maxConcurrency": {
		label: "Ollama Cloud 最大并发",
		description: "每个进程的 Ollama Cloud 子代理并发运行上限；0 表示禁用该提供商专属限制",
	},
	"providers.webSearchOrder": {
		label: "网络搜索提供商顺序",
		description: "web_search 工具的优先提供商排序；未列出的提供商按默认顺序排在其后",
	},
	"providers.webSearchExclude": {
		label: "排除的网络搜索提供商",
		description: "web_search 绝不使用的提供商，即使作为兜底",
	},
	"providers.webSearchGeminiModel": {
		label: "Gemini web_search 模型",
		description: "Gemini Google 搜索接地所用的模型 ID。默认 gemini-2.5-flash。",
	},
	"providers.antigravityEndpoint": {
		label: "Antigravity 端点模式",
		description: "google-antigravity 提供商的端点路由策略（chat、search、image、discovery）",
	},
	"providers.imageOrder": {
		label: "图片生成提供商顺序",
		description: "图片生成的优先提供商排序；未列出的提供商跟随当前会话提供商及内置顺序",
	},
	"providers.fireworksTier": {
		label: "Fireworks 服务等级",
		description:
			'Fireworks 与 Fireworks Nexus 请求的服务路径。Priority 会发送 `service_tier: "priority"` 以在高负载期间换取更高可靠性（单价更高）；Standard 则省略该字段。Fast（`-fast`）、Ultrafast、Flex 及不支持 Priority 通道的路由模型会忽略此项。',
	},
	"live.voice": {
		label: "实时语音音色",
		description:
			"实时语音会话使用的音色（按 ID 或名称）；留空时使用 ChatGPT 账号中选定的音色（Stencil Cloud 默认 marin，Grok Voice 默认 eve）。Stencil Cloud 与自定义实时端点支持其他名称；若 Grok Voice 不支持该名称则回退为 eve。",
	},
	"providers.tts": {
		label: "文字转语音提供商",
		description: "tts 工具的后端：本地端侧神经网络 TTS（Kokoro-82M）或 xAI Grok Voice",
	},
	"tts.localModel": { label: "本地 TTS 模型", description: "本地 TTS 后端使用的端侧神经网络 TTS 模型（Kokoro-82M）" },
	"tts.localVoice": { label: "本地 TTS 音色", description: "本地 TTS 后端使用的 Kokoro 音色（美式/英式，女声/男声）" },
	"tts.localSpeed": {
		label: "本地 TTS 语速",
		description: "本地 TTS 后端（tts 工具、omp say）的语速。1 = 正常；限制在 0.5–2.5",
	},
	"speech.enabled": { label: "语音朗读", description: "助手输出在流式到达时通过扬声器朗读出来" },
	"speech.mode": {
		label: "语音朗读模式",
		description: "朗读内容：all = 助手消息 + 思考；assistant = 仅消息；yield = 仅回合结束时的最终消息",
	},
	"speech.enhanced": {
		label: "增强语音改写",
		description:
			"合成前用微型/smol 模型把助手输出改写为自然的口语文本（描述代码、去掉链接和 markdown）。失败时回退到机械式清理",
	},
	"speech.voice": { label: "语音朗读音色", description: "朗读助手输出时使用的 Kokoro 音色" },
	"speech.speed": { label: "语音朗读语速", description: "朗读助手输出时的语速。1 = 正常；限制在 0.5–2.5" },
	"providers.tinyModel": {
		label: "微型模型",
		description: "会话标题模型：默认在线（/models 中的 TINY 角色，否则为 @smol），或本地端侧模型",
	},
	"providers.tinyModelDevice": {
		label: "微型模型设备",
		description:
			"本地微型模型（标题 + 记忆）的 ONNX 执行提供商。默认仅 CPU 推理。PI_TINY_DEVICE 环境变量可覆盖此项。",
	},
	"providers.tinyModelDtype": {
		label: "微型模型精度",
		description:
			"本地微型模型的 ONNX 量化/精度。默认使用各模型自带的 dtype（q4）；更低精度更快，更高精度更保真。PI_TINY_DTYPE 环境变量可覆盖此项。",
	},
	"providers.unexpectedStopModel": {
		label: "意外停止检测模型",
		description: "意外停止检测的分类器：默认在线（/models 中的 TINY 角色，否则为 smol），或本地端侧模型。",
	},
	"providers.kimiApiFormat": {
		label: "Kimi API 格式",
		description: "Kimi Code 提供商的 API 格式（auto 跟随实时模型元数据）",
	},
	"providers.openaiWebsockets": {
		label: "OpenAI WebSockets",
		description: "OpenAI Codex 模型的 websocket 策略（auto 使用模型默认值，on 强制开启，off 禁用）",
	},
	"providers.streamFirstEventTimeoutSeconds": {
		label: "流首个事件超时",
		description: "等待模型流首个事件的秒数；-1 使用提供商/环境变量默认值，0 禁用看门狗",
	},
	"providers.streamIdleTimeoutSeconds": {
		label: "流空闲超时",
		description: "模型流在事件之间允许保持静默的秒数；-1 使用提供商/环境变量默认值，0 禁用看门狗",
	},
	"providers.openrouterVariant": {
		label: "OpenRouter 路由",
		description: "附加到 OpenRouter 模型 ID 的默认路由变体后缀（当选择器已指定变体时被覆盖）",
	},
	"providers.fetch": { label: "抓取提供商", description: "fetch/read URL 工具的阅读器后端优先级" },
	"codexResets.autoRedeem": {
		label: "Codex 自动兑换已存重置",
		description:
			"自动使用保存的 Codex 限流重置：当轮次被卡、且没有其他账户可接管时，恢复因 5 小时或每周窗口耗尽而被锁的账户；并挽救即将过期的额度。unset 会在首次使用前询问，yes 不提示直接使用，no 禁用两类检查。",
	},
	"codexResets.minBlockedMinutes": {
		label: "Codex 自动兑换最小锁定时长",
		description:
			"仅当自然解锁——已耗尽的 5 小时/每周窗口中最晚的那个重置——距今至少此分钟数时才自动兑换（不要为省去短暂等待而花掉稀缺额度）。调大（如 360）可忽略仅 5 小时窗口的锁定。",
	},
	"codexResets.keepCredits": {
		label: "Codex 自动兑换保留量",
		description:
			"保存的重置低于此数量时绝不自动使用（0 = 最后一份额度也可自动使用）。即将过期的额度例外——保留的额度过期等于什么都没保住。",
	},
	"codexResets.salvageHorizonHours": {
		label: "Codex 重置挽救窗口",
		description:
			"当保存的 Codex 重置将在此小时数内过期、且任一聊天窗口（5 小时或每周）有可恢复的有效用量时，自动将其用掉（0 表示禁用过期挽救）。",
	},
	"exa.enabled": { label: "Exa", description: "所有 Exa 搜索工具的总开关" },
	"exa.enableSearch": { label: "Exa 搜索", description: "启用 Exa 基础搜索、深度搜索、代码搜索和抓取工具" },
	"exa.searchDelayMs": {
		label: "Exa 搜索延迟",
		description: "Exa 网络搜索请求之间的最小延迟（毫秒）；设为 0 禁用节流",
	},
	"exa.enableResearcher": { label: "Exa 研究员", description: "启用 Exa researcher 工具进行 AI 驱动的深度调研" },
	"exa.enableWebsets": { label: "Exa Websets", description: "启用 Exa webset 管理与增强工具" },
	"searxng.endpoint": { label: "SearXNG 端点", description: "用于网络搜索的自托管 SearXNG 实例基础 URL" },

	// ── advanced（无 ui 元数据，归入 Advanced 选项卡）─────────────────────────
	// 常规
	setupVersion: { label: "设置向导版本", description: "记录最近运行过的设置向导版本，用于按版本只展示新增的引导步骤" },
	"auth.broker.url": {
		label: "认证代理 URL",
		description: "远程 `omp auth-broker serve` 主机地址，凭据经它代理；通常由 OMP_AUTH_BROKER_URL 环境变量设置",
	},
	"auth.broker.token": {
		label: "认证代理令牌",
		description: "访问认证代理的令牌；通常由 OMP_AUTH_BROKER_TOKEN 环境变量设置",
	},
	shellPath: { label: "Shell 路径", description: "自定义 shell 可执行文件路径，覆盖自动探测结果" },
	extensions: { label: "扩展路径", description: "启动时额外加载的扩展路径列表" },
	enabledModels: {
		label: "启用模型白名单",
		description: "限定可用模型的选择器模式列表；为空表示不限制（支持按路径作用域配置）",
	},
	enabledProviders: {
		label: "启用的能力提供商",
		description: "额外启用的能力发现提供商 id 列表（支持按路径作用域配置）",
	},
	disabledProviders: {
		label: "禁用的提供商",
		description: "禁用的提供商 id 列表——能力发现来源与模型选择器中的提供商通用",
	},
	disabledExtensions: { label: "禁用的扩展", description: "按 id 禁用的扩展列表（在扩展面板中管理）" },
	modelRoles: { label: "模型角色分配", description: "角色（default、smol、slow、advisor 等）到模型选择器的映射" },
	modelTags: { label: "模型标签", description: "自定义模型标签的名称、颜色与可见性配置" },
	modelProviderOrder: { label: "提供商排序", description: "模型选择器中提供商的显示顺序" },
	cycleOrder: { label: "快速切换循环", description: "模型快速切换循环的角色顺序（默认 smol → default → slow）" },
	// 状态栏与内联图片
	"statusLine.leftSegments": { label: "状态栏左侧分段", description: "状态栏左侧按顺序显示的分段 id 列表" },
	"statusLine.rightSegments": { label: "状态栏右侧分段", description: "状态栏右侧按顺序显示的分段 id 列表" },
	"statusLine.segmentOptions": {
		label: "状态栏分段选项",
		description: "按分段 id 覆盖各分段的渲染选项（键为分段 id）",
	},
	"tui.maxInlineImageColumns": {
		label: "内联图片列宽上限",
		description: "内联图片的最大宽度（终端列数，默认 100）。设为 0 表示不限制（仅受终端宽度约束）。",
	},
	"tui.maxInlineImageRows": {
		label: "内联图片行高上限",
		description: "内联图片的最大高度（终端行数，默认 20）。设为 0 表示仅使用基于视口的限制（终端高度的 60%）。",
	},
	"tui.maxInlineImages": {
		label: "内联图片数量上限",
		description:
			"作为实时终端图形保留的内联图片最大数量（默认 8）。超出上限后较旧的图片经完整重绘回退为文本占位符。设为 0 表示保留所有图片（无限制）。",
	},
	// 重试
	"retry.enabled": { label: "启用重试", description: "API 请求失败时自动重试的总开关" },
	"retry.baseDelayMs": { label: "重试基础延迟", description: "重试之间指数退避的基础等待时间（毫秒，默认 500）" },
	// 语音
	"stt.language": { label: "语音识别语言", description: "语音转文字的识别语言代码（默认 en）" },
	// 压缩
	"compaction.reserveTokens": {
		label: "压缩预留 Token",
		description: "压缩后为模型回复预留的 token 数。不设置表示未显式选择——小窗口恢复时可能换用按比例计算的预留。",
	},
	"compaction.keepRecentTokens": {
		label: "压缩保留最近 Token",
		description: "压缩时原样保留的最近消息 token 数（默认 20000）",
	},
	"compaction.autoContinue": { label: "压缩后自动继续", description: "自动压缩完成后自动继续当前轮次" },
	"compaction.remoteEndpoint": { label: "远程压缩端点", description: "远程压缩服务的端点 URL；未设置时使用默认端点" },
	"compaction.v2RetainedMessageBudget": {
		label: "远程压缩 V2 保留预算",
		description: "远程压缩 V2 中原样保留的消息 token 预算（默认 64000）",
	},
	"branchSummary.reserveTokens": {
		label: "分支摘要预留 Token",
		description: "为分支摘要生成预留的上下文 token 数（默认 16384）",
	},
	// 本地记忆管线
	"memories.enabled": {
		label: "本地记忆（旧版开关）",
		description: "旧版本地记忆开关，仅为向后兼容迁移保留——请改用 memory.backend",
	},
	"memories.maxRolloutsPerStartup": {
		label: "每次启动提取上限",
		description: "单次启动最多运行的记忆提取（rollout）批次数（默认 64）",
	},
	"memories.maxRolloutAgeDays": {
		label: "提取会话最大年龄",
		description: "纳入记忆提取的会话最大年龄（天，默认 30）",
	},
	"memories.minRolloutIdleHours": {
		label: "提取会话空闲时长",
		description: "会话至少空闲此小时数后才纳入记忆提取（默认 12）",
	},
	"memories.threadScanLimit": {
		label: "线程扫描上限",
		description: "启动时扫描记忆提取候选的会话线程数上限（默认 300）",
	},
	"memories.maxRawMemoriesForGlobal": {
		label: "全局汇总原始记忆上限",
		description: "触发全局汇总前允许的原始记忆条数上限（默认 200）",
	},
	"memories.stage1Concurrency": { label: "阶段一并发数", description: "阶段一（逐线程提取）的并发任务数（默认 8）" },
	"memories.stage1LeaseSeconds": { label: "阶段一租约时长", description: "阶段一提取任务的租约时长（秒，默认 120）" },
	"memories.stage1RetryDelaySeconds": {
		label: "阶段一重试延迟",
		description: "阶段一失败任务的重试延迟（秒，默认 120）",
	},
	"memories.phase2LeaseSeconds": {
		label: "阶段二租约时长",
		description: "阶段二（全局汇总）任务的租约时长（秒，默认 180）",
	},
	"memories.phase2RetryDelaySeconds": {
		label: "阶段二重试延迟",
		description: "阶段二失败后的重试延迟（秒，默认 180）",
	},
	"memories.phase2HeartbeatSeconds": { label: "阶段二心跳间隔", description: "阶段二运行时的心跳间隔（秒，默认 30）" },
	"memories.rolloutPayloadPercent": {
		label: "提取负载上下文占比",
		description: "单个提取批次输入允许占模型上下文窗口的比例（默认 0.7）",
	},
	"memories.phase1InputTokenLimit": {
		label: "阶段一输入 Token 上限",
		description: "阶段一每个线程输入的 token 上限（默认 4000）",
	},
	"memories.fallbackTokenLimit": {
		label: "回退 Token 上限",
		description: "模型上下文窗口未知时使用的兜底 token 上限（默认 16000）",
	},
	"memories.summaryInjectionTokenLimit": {
		label: "记忆摘要注入上限",
		description: "注入会话的记忆摘要 token 上限（默认 5000）",
	},
	"autolearn.minToolCalls": {
		label: "自动学习最小工具调用数",
		description: "会话中的工具调用达到此数量后才触发自动学习沉淀（默认 5）",
	},
	// Mnemopi
	"mnemopi.retainEveryNTurns": { label: "Mnemopi 留存间隔", description: "每隔多少轮留存一次转录（默认 4）" },
	"mnemopi.recallLimit": { label: "Mnemopi 召回条数上限", description: "每次召回返回的记忆条数上限（默认 8）" },
	"mnemopi.recallContextTurns": {
		label: "Mnemopi 召回上下文轮数",
		description: "构造召回查询时纳入的最近对话轮数（默认 3）",
	},
	"mnemopi.recallMaxQueryChars": {
		label: "Mnemopi 召回查询长度上限",
		description: "召回查询的最大字符数（默认 4000）",
	},
	"mnemopi.injectionTokenLimit": {
		label: "Mnemopi 注入 Token 上限",
		description: "注入提示词的召回记忆 token 上限（默认 5000）",
	},
	"mnemopi.debug": { label: "Mnemopi 调试日志", description: "输出 Mnemopi 记忆后端的调试日志" },
	// Hindsight
	"hindsight.bankIdPrefix": { label: "Hindsight 记忆库 ID 前缀", description: "为自动生成的记忆库 ID 添加此前缀" },
	"hindsight.bankMission": {
		label: "Hindsight 反思使命",
		description: "创建记忆库时写入的反思使命（reflect mission），引导该库的反思方向",
	},
	"hindsight.retainMission": {
		label: "Hindsight 留存使命",
		description: "创建记忆库时写入的留存使命（retain mission），引导从转录中提取哪些记忆",
	},
	"hindsight.retainEveryNTurns": { label: "Hindsight 留存间隔", description: "每隔多少轮留存一次转录（默认 3）" },
	"hindsight.retainOverlapTurns": {
		label: "Hindsight 留存重叠轮数",
		description: "相邻留存块之间重叠的轮数，避免边界处上下文丢失（默认 2）",
	},
	"hindsight.retainContext": {
		label: "Hindsight 留存上下文标签",
		description: "留存文档附带的上下文标签（默认 omp）",
	},
	"hindsight.recallBudget": { label: "Hindsight 召回预算", description: "召回深度档位：low、mid 或 high（默认 mid）" },
	"hindsight.recallMaxTokens": {
		label: "Hindsight 召回 Token 上限",
		description: "注入召回记忆的最大 token 数（默认 1024）",
	},
	"hindsight.recallContextTurns": {
		label: "Hindsight 召回上下文轮数",
		description: "构造召回查询时纳入的最近对话轮数（默认 1）",
	},
	"hindsight.recallMaxQueryChars": {
		label: "Hindsight 召回查询长度上限",
		description: "召回查询的最大字符数（默认 800）",
	},
	"hindsight.recallTypes": {
		label: "Hindsight 召回类型",
		description: "参与召回的记忆类型（默认 world 与 experience）",
	},
	"hindsight.debug": { label: "Hindsight 调试日志", description: "输出 Hindsight 记忆后端的调试日志" },
	"hindsight.requestTimeoutMs": {
		label: "Hindsight 请求超时",
		description: "Hindsight 一般请求的超时（毫秒，默认 30000）",
	},
	"hindsight.reflectTimeoutMs": {
		label: "Hindsight 反思超时",
		description: "Hindsight 反思请求的超时（毫秒，默认 120000）",
	},
	"hindsight.recallTimeoutMs": {
		label: "Hindsight 召回超时",
		description: "Hindsight 召回请求的超时（毫秒，默认 30000）",
	},
	"hindsight.retainTimeoutMs": {
		label: "Hindsight 留存超时",
		description: "Hindsight 留存请求的超时（毫秒，默认 60000）",
	},
	"hindsight.mentalModelRefreshIntervalMs": {
		label: "Hindsight 心智模型刷新间隔",
		description: "重新读取心智模型的间隔（毫秒，默认 5 分钟）",
	},
	"hindsight.mentalModelMaxRenderChars": {
		label: "Hindsight 心智模型渲染上限",
		description: "心智模型渲染进指令时的最大字符数（默认 16000）",
	},
	// Shell 与工具
	"bashInterceptor.patterns": {
		label: "Bash 拦截规则",
		description: "有序的 bash 拦截规则：正则模式命中时提示改用对应的专用工具",
	},
	"shellMinimizer.settingsPath": {
		label: "Shell 压缩设置文件",
		description: "覆盖压缩器字段默认值的可选 TOML 设置文件路径（支持 ~）",
	},
	"shellMinimizer.only": {
		label: "Shell 压缩白名单",
		description: "仅对这些程序名启用输出压缩（如 git）；为空表示启用所有内置过滤器",
	},
	"shellMinimizer.except": { label: "Shell 压缩排除列表", description: "明确不做输出压缩的程序名" },
	"shellMinimizer.maxCaptureBytes": {
		label: "Shell 压缩捕获上限",
		description: "每条命令捕获的最大字节数，超过则回退为原始未压缩输出（默认 4 MiB）",
	},
	"shellMinimizer.legacyFilters": {
		label: "Shell 旧版过滤器",
		description: "回退到 grep/find/pytest 的旧版过滤行为；未设置时由 OMP_MINIMIZER_LEGACY_FILTERS 环境变量决定",
	},
	"async.maxJobs": { label: "后台任务数上限", description: "并发运行的后台任务最大数量（默认 100）" },
	// 任务
	"task.disabledAgents": {
		label: "禁用的子代理",
		description: "被禁用的子代理名称列表，task 工具不再提供（在 /agents 面板中管理）",
	},
	"task.agentModelOverrides": {
		label: "按子代理的模型覆盖",
		description: "子代理名称到模型选择器的映射，覆盖各 agent 的默认模型（在 /agents 面板中管理）",
	},
	"task.agentPrewalk": {
		label: "按子代理的 Prewalk 覆盖",
		description: "子代理名称到 prewalk 开关状态的映射（在 /agents 面板中按 P 切换）",
	},
	// 技能
	"skills.enabled": { label: "启用技能", description: "技能发现与加载的总开关" },
	"skills.enableCodexUser": { label: "Codex 用户技能", description: "从 ~/.codex/skills 加载技能" },
	"skills.enableClaudeUser": { label: "Claude 用户技能", description: "从 ~/.claude/skills 加载技能" },
	"skills.enableClaudeProject": { label: "Claude 项目技能", description: "从 .claude/skills 加载技能" },
	"skills.enablePiUser": { label: "Pi 用户技能", description: "从 ~/.omp/agent/skills 加载技能" },
	"skills.enablePiProject": { label: "Pi 项目技能", description: "从 .omp/skills 加载技能" },
	"skills.enableAgentsUser": {
		label: "Agents 用户技能",
		description: "从 ~/.agent/skills 与 ~/.agents/skills 加载技能",
	},
	"skills.enableAgentsProject": {
		label: "Agents 项目技能",
		description: "从 .agent/skills 与 .agents/skills 加载技能",
	},
	"skills.customDirectories": { label: "自定义技能目录", description: "额外扫描技能的自定义目录列表" },
	"skills.ignoredSkills": { label: "忽略的技能", description: "按名称 glob 模式忽略的技能列表" },
	"skills.includeSkills": { label: "仅包含的技能", description: "非空时仅加载名称匹配这些 glob 模式的技能" },
	// SearXNG
	"searxng.token": { label: "SearXNG 访问令牌", description: "SearXNG 实例的访问令牌（token 认证）" },
	"searxng.basicUsername": { label: "SearXNG Basic 用户名", description: "SearXNG 实例 HTTP Basic 认证的用户名" },
	"searxng.basicPassword": { label: "SearXNG Basic 密码", description: "SearXNG 实例 HTTP Basic 认证的密码" },
	"searxng.categories": { label: "SearXNG 分类", description: "限定搜索的分类（逗号分隔，如 general,news）" },
	"searxng.engines": { label: "SearXNG 引擎", description: "限定使用的搜索引擎（逗号分隔）" },
	"searxng.language": { label: "SearXNG 语言", description: "搜索结果的偏好语言代码" },
	// 提交
	"commit.mapReduceEnabled": {
		label: "提交分析 Map-Reduce",
		description: "大 diff 的提交信息生成改用逐文件并行分析再汇总的 map-reduce 流程",
	},
	"commit.mapReduceMinFiles": {
		label: "Map-Reduce 最小文件数",
		description: "变更文件数达到此值才启用 map-reduce 分析（默认 4）",
	},
	"commit.mapReduceMaxFileTokens": {
		label: "Map-Reduce 单文件 Token 上限",
		description: "单文件 diff 超过此 token 数时启用 map-reduce 分析（默认 50000）",
	},
	"commit.mapReduceTimeoutMs": { label: "Map-Reduce 超时", description: "map-reduce 分析的超时（毫秒，默认 120000）" },
	"commit.mapReduceMaxConcurrency": {
		label: "Map-Reduce 最大并发",
		description: "map-reduce 逐文件分析的并发上限（默认 5）",
	},
	"commit.changelogMaxDiffChars": {
		label: "更新日志 Diff 字符上限",
		description: "生成更新日志时提供给模型的 diff 最大字符数（默认 120000）",
	},
	// 开发者
	"dev.autoqaPush.token": { label: "自动 QA 推送令牌", description: "推送自动 QA 报告时使用的认证令牌" },
	"dev.autoqaConsent": {
		label: "自动 QA 同意状态",
		description:
			"是否同意分享自动工具问题报告：unset = 首次上报时询问；granted = 记录并（配置推送时）发送；denied = 静默忽略",
	},
	// 存储 GC
	"gc.blobs": { label: "GC 清理 Blob", description: "`omp gc` 时清理不再被引用的会话 blob" },
	"gc.archive": { label: "GC 归档冷会话", description: "`omp gc` 时将长期未活动的会话移入归档" },
	"gc.wal": { label: "GC 处理 WAL", description: "`omp gc` 时处理会话存储的预写日志（WAL）" },
	"gc.coldArchiveAfterDays": { label: "冷归档天数", description: "未活动超过此天数的会话才会被归档（默认 30）" },
	"gc.retainNewestGlobal": {
		label: "全局保留最新会话数",
		description: "无论多旧都保留的最新未活动会话数量（全局，默认 20）",
	},
	"gc.retainNewestPerCwd": {
		label: "每目录保留最新会话数",
		description: "每个工作目录无论多旧都保留的最新未活动会话数量（默认 10）",
	},
	// 思考预算
	"thinkingBudgets.minimal": {
		label: "思考预算（minimal）",
		description: "minimal 思考等级的推理 token 预算（默认 1024）",
	},
	"thinkingBudgets.low": { label: "思考预算（low）", description: "low 思考等级的推理 token 预算（默认 2048）" },
	"thinkingBudgets.medium": {
		label: "思考预算（medium）",
		description: "medium 思考等级的推理 token 预算（默认 8192）",
	},
	"thinkingBudgets.high": { label: "思考预算（high）", description: "high 思考等级的推理 token 预算（默认 16384）" },
	"thinkingBudgets.xhigh": {
		label: "思考预算（xhigh）",
		description: "xhigh 思考等级的推理 token 预算（默认 32768）",
	},
	"thinkingBudgets.max": { label: "思考预算（max）", description: "max 思考等级的推理 token 预算（默认 32768）" },
	"display.hideToolActivity": {
		label: "隐藏工具活动",
		description: "在转录中隐藏模型发起的工具调用及其结果",
	},
	externalThinking: {
		label: "外部思考",
		description: "使用私有 think 工具，并将推理工作交给 GPT Responses 模型",
	},
	"lsp.shared": {
		label: "共享语言服务器",
		description: "通过守护进程代理，让同一项目的 omp 实例共享语言服务器；不可用时回退到私有服务器",
	},
	"browser.relay": {
		label: "浏览器中继",
		description:
			"通过 omp 浏览器中继控制自己的 Chrome 标签页。只需安装一次扩展（`omp browser-relay install`）；浏览器工具需要时会自动启动中继服务器。它优先于浏览器 CDP URL；可设置 PI_BROWSER_RELAY=0 或 PI_BROWSER_RELAY=1 覆盖。",
	},
	"browser.relayBrowser": {
		label: "浏览器中继使用的浏览器",
		description:
			"`omp browser-relay install` 会在这个浏览器中注册扩展，`omp browser-relay chill` 会重启它。“自动”优先用 Google Chrome，未安装时用找到的第一个受支持的浏览器。指定的浏览器没有安装时会提示，不会换成别的。",
	},
	"browser.relayUrl": {
		label: "浏览器中继 URL",
		description: "omp 浏览器中继端点（默认 http://127.0.0.1:9224）",
	},
	"providers.webSearchTimeoutSeconds": {
		label: "网络搜索超时",
		description: "每个提供商的搜索传输硬超时；超时后 web_search 会尝试下一个回退项，单位为秒（最大 300）",
	},
	"searxng.safesearch": { label: "SearXNG 安全搜索" },
	// ── omp 18.2.x 上游新增设置 ─────────────────────────────────────────────
	"advisor.maxNotesPerUpdate": {
		label: "Advisor 每次更新最大笔记数",
		description: "Advisor 单次更新允许写入的笔记上限；较低值更严格、可防刷屏。",
	},
	"browser.freezeOnTurnEnd": {
		label: "回合结束时冻结浏览器标签",
		description: "回合结束时冻结由 OMP 管理的浏览器标签，避免后台标签继续活动。",
	},
	"browser.idleCloseSec": {
		label: "浏览器空闲关闭超时",
		description: "空闲多久后关闭由 OMP 启动的浏览器（秒）；0 表示从不关闭。",
	},
	"collab.autoStart": {
		label: "协作自动启动",
		description:
			"off 仅在执行 /collab 时共享；view 自动托管并由注册表分发只读链接；control 自动托管并分发可操控会话的链接。",
	},
	"compaction.experimentalContextManagement": {
		label: "基于笔记的上下文窗口（实验性）",
		description: "实验性压缩策略：用笔记支撑上下文窗口，可能改变压缩与召回行为。",
	},
	"composer.recallClearedDrafts": {
		label: "召回已清空的草稿",
		description: "清空输入框后仍可在历史中召回该草稿。",
	},
	"composer.shape": {
		label: "输入框形态",
		description: "输入编辑器与状态行的视觉布局。",
	},
	"composer.tokenRate": {
		label: "生成速率显示",
		description:
			"在会话标题旁的工作状态行或原生输入栏的思考级别后显示每秒生成的 token 数。输入栏在回合之间保留上次读数。速率先按流式输出估算，消息完成后按服务商计费的输出 token 数校正。",
	},
	"display.pinnedAgents": {
		label: "固定代理列表",
		description: "编辑器上方固定的活跃代理跳转列表（off 隐藏；collapsed 显示少量行并提供展开器；full 列出全部）。",
	},
	"display.showTurnTime": {
		label: "显示回合耗时",
		description: "在助手消息的用量行显示从提示到产出的总耗时（含工具调用）。",
	},
	"find.enabled": {
		label: "Find（语义搜索）",
		description: "启用语义工作区搜索工具，让代理用自然语言定位行为与符号；行为类查找优先于 grep/glob。",
	},
	"loop.conditionTimeoutMs": {
		label: "循环条件超时（毫秒）",
		description: "loop 条件求值的超时；0 表示不限时。",
	},
	"plan.autosave": {
		label: "自动保存计划",
		description: "计划模式完成时自动把已批准的计划保存到磁盘。",
	},
	"plan.autosaveDir": {
		label: "自动保存目录",
		description: "计划自动保存的目标目录；留空使用默认位置。",
	},
	"spelling.autocomplete": {
		label: "单词自动补全（macOS）",
		description: "以行内提示显示 macOS 词典补全，按 Tab 接受。",
	},
	"spelling.autocorrect": {
		label: "自动更正（macOS）",
		description: "对已完成的词应用有把握的 macOS 拼写更正。",
	},
	"spelling.typoDetection": {
		label: "拼写错误检测（macOS）",
		description: "用当前 macOS 词典标记提示词中的拼写错误。",
	},
	"statusLine.contextLine": {
		label: "上下文响应线",
		description:
			"左右段之间的分隔线如何反映上下文占用（仅 box 输入框）：off 为实心强调线；percentage 已用部分着强调色、其余变暗。",
	},
	"stream.redactPatterns": {
		label: "额外脱敏模式",
		description: "直播屏幕数据发出前额外匹配的脱敏模式。",
	},
	"stream.serverUrl": {
		label: "直播服务器",
		description: "omp stream 使用的直播服务器地址。",
	},
	"task.agentServiceTierOverrides": {
		label: "子任务服务层级覆盖",
		description: "按代理/任务覆盖服务层级的键值映射。",
	},
	"tools.speculativeExecution.enabled": {
		label: "实验性推测执行",
		description: "允许在正常派发前先执行已验证的本地读操作，以降低延迟。",
	},
	"tools.speculativeExecution.maxInFlight": {
		label: "推测执行并发",
		description: "正常派发前允许并行运行的已验证本地读操作上限。",
	},
	"tui.mouse": {
		label: "鼠标点击聚焦",
		description: "允许鼠标点击聚焦终端窗格。",
	},
	"tui.resizeScrollback": {
		label: "重排回滚区",
		description:
			"终端尺寸稳定后如何刷新回滚区中的转录行：append 在保留历史下方按新宽度重放；rebuild 清空回滚区后重放一份当前宽度转录。",
	},
	"tui.titleSpinner": {
		label: "终端标题旋转符",
		description: "终端标题中工作态旋转符的字形集。",
	},
	"tui.vimMode": {
		label: "Vim 编辑模式",
		description: "在输入框启用 Vim 键位编辑。",
	},
	"tui.vimModeDisplay": {
		label: "Vim 模式指示",
		description: "显示当前 Vim 模式（如 NORMAL / INSERT）。",
	},

	// ── 18.9.x 合并后补充 ──────────────────────────────────────────────────
	// model / providers
	"providers.anthropic.slowMode": {
		label: "Anthropic 慢速模式",
		description:
			"Anthropic 订阅的低优先级通道：auto 时，Claude 订阅达到 5 小时上限且 Anthropic 提供该通道便自动切换；也可在 Anthropic 模型上用 /slow on|off 切换。",
	},
	"providers.openaiLiveSteering": {
		label: "OpenAI 实时引导",
		description:
			"在 GPT-6 响应流式输出时，通过 Codex WebSocket 把此刻输入的消息直接送入该响应，而不必等到下一个工具边界。",
	},
	"providers.muse-code.storeResponses": {
		label: "Muse Code 服务端存稿",
		description:
			"把 Muse Code 结果存储在 Meta 服务器上，连接中断的轮次可以恢复而非重跑；存储的运行会在 Meta 侧保留提示词和输出。",
	},
	"providers.cacheWarming": {
		label: "缓存保温",
		description:
			"在上一次请求的提示词缓存过期前进行续期（Anthropic 用 max_tokens 0 预热，其他提供商用单 token 重放）",
	},
	"claudeResets.autoRedeem": {
		label: "Claude 重置自动兑换",
		description:
			"自动使用符合条件的 Claude Cedar 或 Juniper 重置额度。Cedar 仅用于其覆盖的限额；Juniper 只能恢复单独的 5 小时封锁。unset 在首次使用前询问（无提示界面时仅使用 5 分钟内过期的重置）；yes 不询问直接使用；no 禁用封锁恢复与过期打捞。",
	},
	"claudeResets.minBlockedMinutes": {
		label: "Claude 自动兑换最小封锁时长",
		description:
			"仅当自然解封——已耗尽的受覆盖窗口中最晚的重置——距今至少此分钟数时才自动兑换；单独的 5 小时重置绝不会用于每周或按模型的封锁。",
	},
	"claudeResets.keepCredits": {
		label: "Claude 自动兑换保留量",
		description:
			"至少保留此数量的 Claude 重置额度（0 表示最后一个符合条件的也可自动用掉）；保留量适用于提前打捞，但不适用于 5 分钟内过期的重置。",
	},
	"claudeResets.salvageHorizonHours": {
		label: "Claude 重置打捞窗口",
		description:
			"启用自动兑换时，当服务器选择的 Cedar 重置将在此小时数内过期、且其覆盖窗口有可恢复的用量时提前用掉；0 禁用提前打捞。无论用量或保留量如何，5 分钟内过期的符合条件重置仍会被尝试；提供商限额要求仍然适用。",
	},
	"telemetry.otlpExportEnabled": {
		label: "OTLP 遥测导出",
		description: "允许 OMP 通过 OTEL_* 端点导出 trace、日志与指标；更改在下次启动时生效。",
	},
	// advisor
	"advisor.reviewMode": {
		label: "顾问审查模式",
		description: "没有 WATCHDOG.yml 名单时的默认顾问节奏：turn 审查每个主轮次；agent-end 仅在最终产出时审查。",
	},
	"advisor.reviewInterval": {
		label: "顾问审查间隔",
		description:
			"没有 WATCHDOG.yml 名单时的默认顾问节奏：每第 N 次符合条件的主更新审查一次；1 = 每次更新；跳过的更新随下一次计划的审查一并发送。",
	},
	"advisor.evictStaleResults": {
		label: "清理顾问过期结果",
		description: "每次审查前，用简短占位符替换顾问更早审查产生的 read/grep/glob 输出；最近一次审查保留。",
	},
	// context / files
	"compaction.modelThresholds": {
		label: "按模型的压缩阈值",
		description:
			"模型选择器（provider/model-id 或 provider/…* 前缀）到压缩阈值的映射；可用 token 数或百分比，覆盖全局阈值。",
	},
	"compaction.modelThresholdsEnabled": {
		label: "启用按模型的压缩阈值",
		description: "控制 compaction.modelThresholds 映射是否生效。",
	},
	"ttsr.judge": {
		label: "判定规则（judge）",
		description:
			"让 judge 模型角色对每条 `question` 规则评判已完成的回复、推理与工具调用；判定为是则把该规则注入为警告。",
	},
	"edit.modelVariants": {
		label: "按模型的编辑变体",
		description:
			"模型选择器模式到编辑工具变体（replace、patch、hashline、apply_patch、sloppy）的映射；首个匹配生效。",
	},
	// tools / tasks
	"tools.artifactMaxBytes": {
		label: "Artifact 文件上限（MB）",
		description:
			"为流式工具输出（bash、python、js eval）保存的 artifact 文件最大体积；超出时保留开头（最多 3 MB）与最新的末尾，中间以截断提示分隔。0 = 不限。",
	},
	"ratchet.enabled": {
		label: "Ratchet",
		description: "启用 ratchet eval/调优前奏；/ratchet 可为当前会话开启。",
	},
	"archive.enabled": {
		label: "Archive（归档）",
		description: "启用只读的 archive eval 前奏：提示词历史、最近项目、过往会话与回顾。",
	},
	"eval.autoProvision": {
		label: "Eval 环境自动配置",
		description: "首次安装时自动创建托管的 JavaScript eval 包环境。",
	},
	"worktree.onStart": {
		label: "启动时建 Worktree",
		description: "新的交互式会话是否在新的关联 worktree 中开始。",
	},
	"worktree.onExit": {
		label: "退出时处理 Worktree",
		description: "退出时如何处理 omp 启动以来（启动时或通过 /wt）创建的 worktree。",
	},
	"task.speculativeLaunch": {
		label: "投机式任务启动",
		description:
			"批量子代理在其 tasks[] 项流式解析完成时立即启动，而不等待整个 task 调用结束；若最终调用校验失败、被阻止或参数变化，已启动的 agent 会被中止。需要 task 自动批准且没有扩展工具生命周期处理器。",
	},
	"task.completionProbe": {
		label: "子代理完成度探测",
		description:
			"通过类似 /btw 的缓存旁路请求，询问运行中的子代理任务完成度：分别在 2、5、10、30 分钟后及此后每小时估算一次；估算值显示在 wait 与 task 视图中。仅交互式会话主 Agent 派生的子代理会被询问；print、RPC、ACP 与 SDK 运行从不探测。",
	},
	"task.agentCompactionThresholdOverrides": {
		label: "按 agent 的压缩阈值覆盖",
		description: "agent 名称到压缩阈值的映射；命中时覆盖 compaction.modelThresholds 与全局阈值。",
	},
	"task.agentAccountPools": {
		label: "按 agent 的账号池",
		description: "agent 名称到可用 OAuth 账号（按提供商列出身份键）的映射；限制该子代理只能使用列出的账号。",
	},
	"title.icons": {
		label: "标题图标",
		description: "新生成或 /rename 会话标题前添加的图标与短代码。",
	},
	"title.generator": {
		label: "标题生成器",
		description: "根据用户消息为未命名会话命名的方式。",
	},
	"skills.registryUrl": {
		label: "技能注册表",
		description: "`omp skill` 用于安装、搜索与发布技能的 Skillshare 注册表（https://host[:port]）。",
	},
	"browser.tern": {
		label: "Tern 浏览器",
		description:
			"在 Tern 面板中把浏览器标签以画中画覆盖在 omp 面板上（原生 WebView），而非无头 Chromium；无可用 Tern 窗口时回退 Chromium。显式 app 选项、relay 与浏览器 CDP URL 优先；app.tern:false 可单独退出。可用 PI_BROWSER_TERN=0 或 =1 覆盖。",
	},
	"ida.enabled": {
		label: "IDA Pro",
		description: "用 IDA Pro（idalib）打开 read 读取的可执行文件并启用 ida 工具；未找到 IDA 安装时无效。",
	},
	"ida.python": {
		label: "IDA Python",
		description: "能导入 ida_domain 与 idapro 的 Python 解释器；留空自动检测。",
	},
	"ida.installDir": {
		label: "IDA 安装目录",
		description: "包含 libidalib 的目录，导出为 IDADIR；留空自动检测（$IDADIR、ida-config.json、标准安装路径）。",
	},
	"ida.maxOpen": {
		label: "IDA 同时打开上限",
		description:
			"每个项目最多同时打开的 IDA 数据库数（omp ps 中的 omp.ida.* 守护进程）；再打开时保存并关闭最久未用的空闲库。",
	},
	"ida.idleCloseSec": {
		label: "IDA 空闲关闭超时",
		description: "空闲超过此秒数的 IDA 数据库将被保存并关闭（0 = 从不）；exec 命名空间在重新打开时重置。",
	},
	"mcp.startupTimeoutMs": {
		label: "MCP 启动等待窗口",
		description: "等待初始 MCP 工具发现的毫秒数；0 表示一直等到连接就绪。",
	},
	// advanced（无 ui 元数据，归入 Advanced 选项卡）
	"auth.accountPolicies": {
		label: "账号策略",
		description: "按账号的认证路由与配额策略（JSON 数组），通常由 omp auth-gateway / usage 工作流写入。",
	},
	modelPresets: {
		label: "模型预设",
		description: "命名模型预设的映射；由 /modelpreset 命令与模型中心管理。",
	},
	"gc.stale": {
		label: "GC 清理陈旧文件",
		description: "`omp gc --apply` 时同时删除陈旧的用户可见文件（过期调试报告、协作副本、悬空标记等）；默认关闭。",
	},
	"gc.staleRetainNewest": {
		label: "陈旧清理保留最新数",
		description: "陈旧清理阶段始终保留的最新条目数（默认 20）。",
	},
	"gc.staleRetainDays": {
		label: "陈旧清理保留天数",
		description: "陈旧清理保留此天数内的条目（默认 30）。",
	},
	"advisor.continueSeverity": {
		label: "顾问唤醒级别",
		description:
			"顾问批注在 Agent 已给出最终答复后唤醒它所需的最低级别；低于此级别的批注只作为卡片留在转录末尾，随你的下一条消息送达 Agent。",
	},
	"computer.backgroundFallback": {
		label: "后台输入降级",
		description:
			"窗口输入的后台通道不可用时的处理方式：以接管方式重跑并把焦点还给你的应用（macOS；其他平台为普通接管），或拒绝——同时阻止 Agent 自行抢占前台或打开 macOS 菜单。",
	},
	"task.structured": {
		label: "结构化任务结果",
		description:
			"在 task 工具上暴露 outputSchema/schemaMode，子代理结果通过 yield 工具返回并按调用方或 agent 的输出 schema 校验。关闭时 task 子代理没有 yield 工具、以纯文本返回最终消息（定义中设 structured: true 的 agent 除外）；eval agent()/workpool 产生的子代理始终返回结构化结果。",
	},
	"task.agentSoftRequestBudget": {
		label: "按 Agent 的软请求预算",
		description: "按 agent 名覆盖 task.softRequestBudget 的映射；某 agent 的值为 0 时关闭其预算保护。",
	},
	"sharpshooter.minPromptLength": {
		label: "Sharpshooter 最短消息长度",
		description: "短于此字符数的用户消息跳过 Sharpshooter 提取（默认 16）。",
	},
	"gc.compress": {
		label: "压缩冷会话文件",
		description: "通过文件系统透明压缩（APFS、NTFS）就地重写冷会话文件；需显式开启。",
	},
	"gc.compressAfterDays": {
		label: "压缩闲置天数",
		description: "压缩闲置超过此天数的会话文件（默认 7）。",
	},
	// omp 18.14–18.15
	"btw.inject": {
		label: "/btw 引导注入",
		description:
			"当 /btw 收到针对主会话的可执行请求、纠正或偏好时，在 <inject> 标签中提供起草好的引导提示，可点击发送或按 Alt+I（app.btw.inject）发送到主会话。",
	},
	"btw.ternActions": {
		label: "/btw 与侧边回复的 Tern 操作",
		description:
			"在 Tern 中，允许 /btw 和侧边回复按你的要求打开新区块、标签页、会话和文件。它们绝不会在其中启动命令，也不会向区块输入内容、移动或关闭区块。",
	},
	steeringTarget: {
		label: "引导目标",
		description:
			"代理工作时按 Enter 的行为：steer 将消息直接发给代理；aside 在当前运行的侧边对话中立即以代理口吻回复，仅将必须处理的请求转发为引导消息（快速连按两次 Enter 可直接发给代理）。",
	},
	"task.agentSpotlightOverrides": {
		label: "子代理 Spotlight 覆盖",
		description: "按子代理名称单独启用或关闭 Spotlight 实验（映射为 true 或 false）。",
	},
	"tools.textToolCalls": {
		label: "危险地启用行内文本工具调用",
		description:
			"执行模型以纯文本写出的工具调用（DeepSeek、Kimi K2、Ollama 上的 Qwen、无原生工具调用能力的模型及行内编辑恢复）。危险：文件、网页或图片可能诱导模型输出调用文本，omp 无法分辨是否出自模型本意。关闭时此类调用会报错，首次触发会询问是否为该模型开启（已发起过常规工具调用的除外）；手动设为 false 可永不询问。/text-tools 可切换当前模型；启用时若缺少工具要求的意图仍会拒绝；项目配置无法设置此项。",
	},
	"providers.deltaTunnel": {
		label: "增量隧道",
		description:
			"为每个会话通过单一 WebSocket 发送 omp pass 和 auth-gateway 请求，仅上传相对上次请求的增量变化；若服务端拒绝则自动回退到 HTTP。",
	},
	"task.capEffortAtParent": {
		label: "以父代理思考深度为上限",
		description:
			"限制子代理的思考深度不超过其父会话（含自动级别、effort 提示、后续调整及恢复后）；关闭则允许子代理按自身配置深度运行。用户显式标注的 ^model:level 不受此限制。",
	},
	"task.promptCacheFanout": {
		label: "共享子代理提示词缓存头",
		description:
			"在 OpenAI GPT-5.6+ 上同时启动多个子代理时，由首个子代理写入共享系统提示词缓存，其余子代理等待其首段输出后再命中读取。",
	},
	"live.provider": {
		label: "实时语音服务商",
		description: "运行实时语音通话的服务商；设置 live.endpoint 时将被其覆盖。",
	},
	"live.idleStopMinutes": {
		label: "实时通话空闲自动结束（分钟）",
		description: "无语音输入且无代理活动达到该分钟数后自动结束 /live 通话以停止计费；设为 0 则不自动结束。",
	},
	"mcp.namespaceThreshold": {
		label: "MCP 命名空间阈值",
		description:
			"当单个 MCP 服务器的工具数超过此阈值时，将其折叠为单一命名空间（eval 全局对象与 mcp-<server> 命令）并按前缀分组；设为 0 禁用。",
	},
	"hindsight.globalScope": {
		label: "Hindsight 全局作用域",
		description:
			"允许 retain 和 learn 使用 scope: global，不带项目标签存储记忆，所有项目都能召回。需要 global 或 per-project-tagged 作用域。",
	},
	"judgment.attemptTimeoutMs": {
		label: "判断模型尝试超时（毫秒）",
		description: "配置了备用模型时，判断模型超过此时长（默认 3000 毫秒）未完成即改用备用模型，并短暂跳过超时的路由。",
	},
	"prewalk.from": {
		label: "Prewalk 规划模型",
		description: "/prewalk restart 返回用于规划的模型或角色（默认 '@default'）。",
	},
	"prewalk.into": {
		label: "Prewalk 目标",
		description:
			"Prewalk 在首次编辑/写入时交接到的模型或角色（默认 '@smol'），用于 /prewalk、/prewalk restart、启用 Prewalk 和 --prewalk。自动 Prewalk 使用自己的目标。",
	},
	"providers.openai-codex.daybreak": {
		label: "Codex Daybreak Blue",
		description:
			"在符合条件的 ChatGPT 账号上自动申请 Daybreak Blue 网络安全访问计划。OpenAI 可能使用 Daybreak Blue 会话内容改进模型。不影响专用 Daybreak Blue 模型（gpt-daybreak-blue-*），它们仍可能以 Daybreak 会话运行。",
	},
	"task.perCallModel": {
		label: "按调用指定模型",
		description:
			"是否允许子代理调用用一个精确的 provider/model-id[@upstream][:level] 选择器指定模型。@upstream 固定属于模型身份，仅聚合服务支持。只接受配置中已可路由的模型。项目设置只能关闭、不能开启，也不能批准模型。",
	},
	"task.perCallModelAllow": {
		label: "按调用模型允许列表",
		description:
			"精确选择器：`provider/model-id`，仅固定的 OpenRouter/Vercel 路由可带 `@upstream`（如 `openrouter/x@y`）。设置后，按调用指定的模型还必须在此列表中。留空表示配置允许的所有模型。项目列表只能进一步收窄。",
	},
	"title.refreshAfterPrompts": {
		label: "每 N 次提示刷新标题",
		description:
			"单位是你发送的提示次数，不是时间；0 表示关闭。每隔这么多次提示，让判断模型检查自动生成的会话标题是否仍符合对话，不符合时重新生成。你自己设置的标题不会被替换。",
	},
	"magicKeywords.chillax": {
		label: "Chillax 关键字",
		description:
			"单独输入 chillax 时，把思考降到模型的最低强度（支持逐条消息调整强度的模型，回合进行中也可），并附加其隐藏提示。",
	},
	"codexResets.autoRedeem5h": {
		label: "Codex 自动使用已保存重置（5 小时）",
		description:
			"在仅受 5 小时限制的阻塞上，以及最长聊天窗口为 5 小时的即将过期额度上，使用已保存的 Codex 重置。未设置时先询问，从不在未提示时使用；“是”直接使用；“否”从不使用。",
	},
	"codexResets.autoRedeemWeekly": {
		label: "Codex 自动使用已保存重置（每周）",
		description:
			"在每周阻塞上，以及最长聊天窗口为每周的即将过期额度上，使用已保存的 Codex 重置。仅从短暂的 429 等待得知的阻塞需要两个 Codex 窗口都满足。未设置时先询问，从不在未提示时使用；“是”直接使用；“否”从不使用。",
	},
	"claudeResets.autoRedeem5h": {
		label: "Claude 自动使用已保存重置（5 小时）",
		description:
			"在仅受 5 小时限制的阻塞上，以及覆盖的最长限额为 5 小时的即将过期额度上，使用 Claude Cedar 或 Juniper 重置。未设置时先询问，从不在未提示时使用；“是”直接使用；“否”从不使用。",
	},
	"claudeResets.autoRedeemWeekly": {
		label: "Claude 自动使用已保存重置（每周）",
		description:
			"在每周或特定模型的阻塞上，以及覆盖的最长限额为每周的即将过期额度上，使用 Claude Cedar 重置。未设置时先询问，从不在未提示时使用；“是”直接使用；“否”从不使用。",
	},
	"claudeResets.autoRedeemFable": {
		label: "Claude 自动使用 Fable 重置",
		description:
			"使用 Claude Fable 发布重置，它会恢复 Fable 每周用量以及 5 小时窗口。只有此设置控制它们。未设置时先询问，从不在未提示时使用；“是”直接使用；“否”从不使用。",
	},
	"task.autoParallel": {
		label: "自动并行",
		description:
			"让通过“judge”角色解析的原生判断模型判断每条新的顶层提示中哪些部分可以并发运行。需要原生判断模型和 task 工具；缺少它们时不做判断。",
	},
	"task.steps": {
		label: "顺序任务步骤",
		description:
			"派生任务接收有序的 `steps`，而不是单个 `task`：子代理先收到第一步，完成后再收到下一步；超过 4 步时，前面的消息会合并两步或更多。最后一步的结果即任务结果。",
	},
	"browser.webkit": {
		label: "WebKit 浏览器",
		description:
			'引擎已安装时，在 omp 自带的无头 WebKit 引擎中打开浏览器标签页，而不是托管的 Chromium（未安装任何浏览器时，omp 会先把它下载到 ~/.o2/lib/abkit，再考虑 Chrome for Testing；见“浏览器 WebKit 路径”）。在引擎不提供查看窗口的平台上，可见浏览器仍使用 Chromium，引擎无法启动的标签页也是如此；显式的 app、中继、浏览器 CDP URL、Tern 和 cmux 优先；app "chromium" 可让单次打开不用它。设置 PI_BROWSER_WEBKIT=0 或 PI_BROWSER_WEBKIT=1 可覆盖。',
	},
	"browser.webkitPath": {
		label: "浏览器 WebKit 路径",
		description:
			"omp 的 WebKit 引擎：它的宿主可执行文件，或包含它（名为 ABHost，Windows 上为 ABHost.exe）的 ABKit 引擎目录。未设置时运行已安装的引擎 ~/.o2/lib/abkit/ABHost（Windows 上为 ABHost.exe）。支持 ~。PI_BROWSER_WEBKIT_PATH 可覆盖它。",
	},
	"mcp.builtinTransforms": {
		label: "MCP 内置替换",
		description: "跳过已被 omp 自带工具取代的 MCP 服务器（例如 eval 运行 JavaScript 时的 Codex node_repl）",
	},
	"mcp.evalNamespaces": {
		label: "MCP eval 命名空间",
		description:
			"把每个 MCP 服务器作为 eval 全局对象暴露（如 github.create_issue(...)），而不是顶层工具或 xd:// 工具",
	},
	"providers.cacheWarmingStrategy": {
		label: "缓存保温策略",
		description: "续期不再划算时如何衔接长时间工具调用：在缓存过期前压缩历史，或让缓存过期",
	},
	"providers.cacheWarmingCompactPercent": {
		label: "缓存衔接压缩比例",
		description: "提示词达到上下文窗口的这一比例后，长时间工具调用才可能用压缩来衔接；与 token 阈值取较低者",
	},
	"providers.cacheWarmingCompactTokens": {
		label: "缓存衔接压缩 token 数",
		description: "提示词达到这一 token 数后，长时间工具调用才可能用压缩来衔接；与窗口比例取较低者",
	},
	"task.crossInstance": {
		label: "跨实例代理消息",
		description: "允许同一文件夹中的其他 omp 实例读取代理输出，并发送可唤醒代理的消息",
	},
	"composer.predictions": {
		label: "输入框预测",
		description:
			"回合完成后，让当前模型预测你的下一条消息，并以浅色文字显示在空输入框中；按 Tab 填入但不发送。额外用量：每个完成的回合会针对整个对话多发一次计费请求（计入 /stats）",
	},
	"composer.providerIcon": {
		label: "提供商图标",
		description:
			"在原生输入框栏中，在模型名称前显示对应提供商的图标：优先使用 /model 中心中设置的图标（models.yml 中的 `providerIcons`），否则使用 Tern 内置的对应徽标。",
	},
	"tui.screen": {
		label: "屏幕模式",
		description:
			"会话在普通终端中的绘制方式（Tern 会自行绘制）：内联模式将对话记录保留在终端滚动历史中；全屏模式使用备用屏幕，输入框固定在底部，对话记录在 omp 内滚动（PgUp/PgDn、Ctrl+Home/Ctrl+End、鼠标滚轮），退出时会写入终端，除非关闭“全屏退出时输出记录”。拖动可选择文本；双击选词，三击选行。按住 ⇧ 拖动（iTerm2 中为 Option+拖动）可绕过 omp 选择。",
	},
	"tui.copyOnSelect": {
		label: "全屏选中即复制",
		description: "在全屏模式下松开鼠标时自动复制选中的文本（默认开启）。",
	},
	"tui.wheelLines": {
		label: "全屏滚轮滚动行数",
		description: "全屏模式下每次滚轮事件滚动的行数；设为 0 则跟随手势速度。",
	},
	"tui.fullscreenMouse": {
		label: "全屏鼠标支持",
		description: "使用鼠标进行对话记录选择、滚动条拖动和滚轮滚动。关闭后交由终端处理文本选择，请改用键盘滚动。",
	},
	"tui.exitTranscript": {
		label: "全屏退出时输出记录",
		description: "退出全屏时将对话记录写入普通屏幕。关闭后会恢复原始屏幕而不追加记录。",
	},
	"tui.scrollbar": {
		label: "全屏滚动条",
		description: "内容超出视口时在全屏模式下显示滚动条（默认开启）。",
	},
	"tui.codeFrame": {
		label: "代码块边框",
		description:
			"用带有语言标识的顶部虚线和底部空白虚线来框住代码块，代替字面上的 ``` 行（包括缩进代码块）。选择代码行会复制相同文本；选择整个代码块时会复制细虚线而非 ``` 围栏。仅适用于普通终端，原生视图会忽略此项。",
	},
	"providers.openaiExternalWebAccess": {
		label: "OpenAI 实时网页搜索",
		description: "允许 OpenAI API 网页搜索抓取实时网页。关闭后仅搜索 OpenAI 的缓存索引；医疗模型仅搜索其临床索引。",
	},
	"toolInterceptor.enabled": {
		label: "工具拦截器",
		description: "在请求用户审批之前，拦截匹配拦截规则或评判问题的工具调用。",
	},
	"act.enabled": {
		label: "Act（评判模型选点操作）",
		description:
			"在浏览器操作中启用 tab.act/tab.expect，在桌面控制中启用 win.act/win.expect：由 judge 模型角色根据意图选择目标元素或检查屏幕。设为自动时，当首个可用的评判模型为原生模型时启用。",
	},
	"ssh.multiplexing": {
		label: "SSH 多路复用",
		description:
			"针对每台主机共享一条 OpenSSH ControlMaster 连接用于 ssh:// 读取、写入和探测。关闭后不再传递 ControlMaster/ControlPath/ControlPersist 参数，使 ssh_config（或 ssh 包装脚本）原样生效，每次调用都会建立独立连接。",
	},
	"usage.refreshInterval": {
		label: "配额刷新频率",
		description:
			"轮询提供商配额接口以更新状态与账号排序的频率。关闭：不后台轮询，仅通过响应头、手动刷新与重置更新；若启用了认证代理则按其自身周期轮询。",
	},
	"tui.titlePrefix": {
		label: "终端标题前缀",
		description: "置于 omp 终端标题前的文本（如按配置区隔的 emoji）；留空表示无前缀。扩展自定义标题保持原样显示。",
	},
	"input.confirmExit": {
		label: "退出确认",
		description: "空输入框下按 Ctrl+D 退出前的行为：直接退出、短时间内连按两次退出，或弹出确认提示。",
	},
	"input.confirmClear": {
		label: "清空输入确认",
		description: "非空输入框下按 Ctrl+C 清空前的行为：直接清空、短时间内连按两次清空，或弹出确认提示。",
	},
	"input.confirmInterrupt": {
		label: "中断回合确认",
		description: "主代理运行时按 Esc 先确认再停止当前回合；停止按钮仍会立即中断。",
	},
	"prewalk.escalateTimeoutMs": {
		label: "升级评判超时（毫秒）",
		description:
			"自动预查（Auto Prewalk）升级模式等待评判模型的毫秒数（默认 1000）；超时后保持当前模型执行。若评判模型常超过 1 秒返回，可适当调高。",
	},
	thinkingProgressUpdates: {
		label: "以进度说明替代思考摘要",
		description:
			"在工具调用间隙显示模型输出的简短进度说明，而非思考摘要（适用于 Claude Fable 5、Mythos 5.1+、Opus 5.5、Sonnet 5.5）。",
	},
	"providers.anthropic.cacheKeepalive": {
		label: "Anthropic 缓存保活",
		description:
			"在活跃会话期间每 30 秒续期一次 Claude 订阅的 1 小时提示词缓存（需账号支持 `cache-keepalive-2026-09-03` beta）。开启续期后，缓存将在最后一次续期约 5 分钟后过期，而非最后一次请求后 1 小时。",
	},
	"live.sleepPrevention": {
		label: "实时语音防休眠",
		description: "在整个实时语音通话期间（含聆听与回合间隙）阻止系统休眠；手动锁屏仍可正常生效。",
	},
	"tools.approvalKeys": {
		label: "审批快捷键策略",
		description:
			"响应审批提示的按键方式。设为严格时将忽略 Enter 并将方向键留给输入框，防止习惯性按 Enter 误批、误拒或发出半成品草稿；使用点击或 Ctrl+Enter 批准，Esc 拒绝。",
	},
	"lsp.projectConfig": {
		label: "项目级 LSP 配置",
		description:
			"从项目目录加载语言服务器定义（工作区下的 lsp.json/.lsp.*、.omp/ 与 .claude/ 等项目配置目录及项目级插件）。关闭时仅加载用户级配置；项目配置不可覆盖此项。",
	},
	"lsp.localBinaries": {
		label: "优先使用项目本地 LSP 程序",
		description:
			"优先从项目目录（node_modules/.bin、.venv/bin、venv/bin、vendor/bundle/bin、bin 等）解析语言服务器可执行文件，而非系统 PATH。关闭时仅从 PATH 解析；项目配置不可覆盖此项。",
	},
	"lsp.workspaceDiagnostics": {
		label: "工作区级诊断检查",
		description:
			'允许 file 为 "*" 的 LSP 诊断运行项目检查器（cargo check、npx tsc --noEmit、go build、pyright），该操作会执行项目内的代码与配置。项目配置不可覆盖此项。',
	},
	"task.peerMessaging": {
		label: "子代理间协作消息",
		description: "允许子代理向同级代理及主代理发送消息。关闭后子代理不获取同级列表，仅通过最终结果回报。",
	},
	"input.continueShortcuts": {
		label: "继续快捷键",
		description:
			"单独提交其中任意一项时，直接恢复代理执行而不发送消息（若回合正在运行则会先中断）；未选中的项按普通消息发送。",
	},
	relocateForeignReasoning: {
		label: "向 Claude 保留其他模型的推理内容",
		description: "切换到 Claude 后，将其他模型推理中的代码块和技术笔记保留在其工具结果中，而不是丢弃这些推理内容。",
	},
	"task.pendingJobs": {
		label: "子代理未完成后台作业处理",
		description: "子代理结束时如果其启动的后台作业仍在运行，应如何处理。",
	},
	"exa.searchMode": {
		label: "Exa 搜索模式",
		description: "使用 API 密钥时 Exa 的搜索方式。",
	},
	"display.usage.enabled": {
		label: "用量信息行",
		description: "在助手回复下方显示用量信息；具体显示项由「用量显示项」控制。",
	},
	"display.usage.items": {
		label: "用量显示项",
		description: "轮次项在结束本轮的回复下方显示一行；请求项在每次请求下方显示一行。",
	},
	"providers.anthropic.dumpRefusals": {
		label: "保存被拒请求",
		description:
			"当 Claude 拒绝请求时，将请求及拒绝前已流式输出的回复保存到 ~/.omp/logs/http-400-requests/（保留 7 天，总计上限 64 MB），错误信息会包含文件路径。",
	},
	"providers.webSearchProviderChoice": {
		label: "模型自选搜索引擎",
		description: "允许模型每次请求时从网络搜索链中自主选择一个引擎。被选中的引擎不会再回退到搜索链中的其他引擎。",
	},
	"mnemopi.denseMinCosine": {
		label: "向量检索最小余弦相似度",
		description: "Mnemopi 稠密向量检索的最小余弦相似度阈值。",
	},
	modelPreset: {
		label: "默认模型预设",
		description: "新建会话自动应用的模型预设名称。",
	},
	"composer.bar": {
		label: "输入框状态栏",
		description:
			"原生输入框状态栏（Tern）在模型、推理强度和发送按钮旁显示的项目。文件夹、分支与 PR 位于前面，费用位于最后；其余项目按此顺序从左到右排列，宽度不足时优先隐藏末尾项。",
	},
	"images.evictionStep": {
		label: "图片与音频淘汰步长",
		description:
			"当对话中的图片数量、图片体积或解码音频超过提供商上限时，按上限的该百分比分步淘汰最早的内容。步长越大，一次清理越多但改写缓存提示词的频率越低；设为 0 则仅淘汰超出部分，每新增一张图片或一段录音都会打断提示词缓存。",
	},
	"providers.geminiStreamToolArguments": {
		label: "Gemini 流式输出工具参数",
		description:
			"在生成时流式传输 Gemini 3+ 的工具调用参数（Vertex AI、Google AI Ultra）。长调用可实时看到进度，但出现格式错误的概率明显更高。",
	},
	"live.inputDevice": {
		label: "实时语音麦克风",
		description: "本机实时语音会话使用的麦克风设备 ID；留空表示使用系统默认设备。",
	},
	"live.outputDevice": {
		label: "实时语音扬声器",
		description: "本机实时语音会话使用的扬声器设备 ID；留空表示使用系统默认设备。",
	},
	"live.echoCancellation": {
		label: "实时语音回声消除",
		description: "从本机麦克风拾音中消除通话自身声音，不使用耳机也能外放通话。",
	},
	"live.noiseSuppression": {
		label: "实时语音降噪",
		description: "在实时语音通话中抑制本机麦克风的持续背景噪声。",
	},
	"live.autoGain": {
		label: "实时语音自动增益",
		description: "在实时语音通话中自动平衡本机麦克风音量。",
	},
	"context.applyToolChangesImmediately": {
		label: "立即应用工具变更",
		description:
			"启用、禁用或连接工具及 MCP 服务器时立即向模型生效。每次变更都会改写提示词缓存前缀，导致下一次请求按全额输入计费（打断缓存）。关闭后在缓存未过期时暂存变更并告知模型变化，留待下次刷新、压缩或 /reload 生效；缓存不过期的模型始终立即生效。",
	},
	"computer.agentCursor": {
		label: "桌面代理光标",
		description:
			"在代理指向、点击与拖拽的位置显示独立动画光标（不会移动你的系统鼠标，且对截图隐藏）。于下次桌面会话生效。",
	},
	"display.requestStatusDelaySeconds": {
		label: "请求状态提示延迟",
		description: "回复长时间无进展时，等待多少秒后在其下方显示当前提供商请求状态（等待中、重试中或无数据返回）。",
	},
	"paste.autoFileThreshold": {
		label: "大段粘贴优先存为文件",
		description: "超过该行数的粘贴会在大段粘贴菜单中将「作为本地文件附加」置顶并默认选中。设为 0 保持常规顺序。",
	},
	thinkingTitles: {
		label: "以思考标题替代摘要",
		description:
			"显示模型当前进展的简短实时标题而非思考摘要（适用于 Anthropic API 的 Claude 4 及更新模型；测试功能，启用 HIPAA 的组织不可用）。",
	},
	"live.model": {
		label: "实时语音模型",
		description: "在 Stencil Cloud 上进行实时语音通话使用的模型；Codex 与自定义实时端点使用各自默认模型。",
	},
	"tools.agentCursorStyle": {
		label: "代理光标样式",
		description: "桌面操控与 Chrome 中继使用的指针样式，独立于终端主题。",
	},
	"spotlight.model": {
		label: "Spotlight 模型",
		description: "Spotlight 使用的重排模型。使用自定义端点时可在 spotlight.model 中指定其模型 ID。",
	},
};
