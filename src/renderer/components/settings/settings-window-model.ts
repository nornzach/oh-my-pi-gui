import type { SettingProvenance } from "../../../shared/rpc-types";
import { GUI_DISPLAY_BOOL_FIELDS, GUI_DISPLAY_LEGACY_PATHS } from "../../lib/display-preferences";
import { localizedLabels } from "../../lib/i18n";
import type { TabItem } from "../common";
import { GENERAL_SCHEMA_TABS, GUI_TAB_ID, isSettingSupportedInGui } from "./settings-schema-utils";

export { GUI_TAB_ID };

export type LoadState = "loading" | "error" | "ready";

/** Launch-profile text fields that commit on blur (checkboxes/chips apply immediately). */
export type LaunchTextField = "systemPrompt" | "appendSystemPrompt" | "profile" | "sessionDir" | "config";
export const LAUNCH_TEXT_FIELDS: readonly LaunchTextField[] = [
	"systemPrompt",
	"appendSystemPrompt",
	"profile",
	"sessionDir",
	"config",
];
/** Prompt fields keep whitespace verbatim (the CLI takes the literal value); the rest trim. */
export const LAUNCH_VERBATIM_FIELDS: Record<string, true> = { systemPrompt: true, appendSystemPrompt: true };

export interface SettingsResponseData {
	values?: Record<string, unknown>;
	provenance?: Record<string, SettingProvenance>;
	advisorEnabled?: boolean;
	advisorActive?: boolean;
}

export const CAPABILITIES_TAB_ID = "capabilities";
export const PROVIDERS_TAB_ID = "providers";
export const SKILLS_TAB_ID = "skills";
export const MCP_TAB_ID = "mcp";
export const RESOURCES_TAB_ID = "resources";
export const HOOKS_TAB_ID = "hooks";
export const COMMANDS_TAB_ID = "commands";
export const SECURITY_TAB_ID = "security";
export const SSH_TAB_ID = "ssh";
export const UPDATES_TAB_ID = "updates";
/** Settings without UI metadata (advanced): searchable flat list. */
export const ADVANCED_TAB_ID = "advanced";
export const SHORTCUTS_TAB_ID = "shortcuts";

export const MANAGEMENT_TAB_IDS = new Set([
	SKILLS_TAB_ID,
	MCP_TAB_ID,
	RESOURCES_TAB_ID,
	HOOKS_TAB_ID,
	COMMANDS_TAB_ID,
	SECURITY_TAB_ID,
	SSH_TAB_ID,
	UPDATES_TAB_ID,
]);

/** Master-detail pages whose panes scroll on their own, sized to the window. */
export const FILL_HEIGHT_TAB_IDS = new Set([SKILLS_TAB_ID, SSH_TAB_ID]);

export function isAgentSchemaTab(tab: string, schema: { tabs: { id: string }[] } | null): boolean {
	if (schema?.tabs.some(schemaTab => schemaTab.id === tab)) return true;
	return (
		!MANAGEMENT_TAB_IDS.has(tab) &&
		tab !== GUI_TAB_ID &&
		tab !== SHORTCUTS_TAB_ID &&
		tab !== CAPABILITIES_TAB_ID &&
		tab !== ADVANCED_TAB_ID
	);
}

export type SettingsNavGroupId =
	"experience" | "models" | "tasks" | "tools" | "extensions" | "security" | "memory" | "system";

export interface SettingsNavGroup {
	id: SettingsNavGroupId;
	labelKey: `settings.nav.${SettingsNavGroupId}`;
	items: TabItem[];
}

/** Stable page ids preserve commands and deep links while navigation follows user intent. */
export function buildSettingsNavGroups(
	schema: {
		tabs: { id: string; label: string }[];
		entries: { path?: string; tab?: string; tuiOnly?: boolean }[];
	} | null,
): SettingsNavGroup[] {
	const groups: SettingsNavGroup[] = [
		{
			id: "experience",
			labelKey: "settings.nav.experience",
			items: [
				{ id: GUI_TAB_ID, label: "General" },
				{ id: SHORTCUTS_TAB_ID, label: "Keyboard shortcuts" },
			],
		},
		{ id: "models", labelKey: "settings.nav.models", items: [] },
		{ id: "tasks", labelKey: "settings.nav.tasks", items: [] },
		{ id: "tools", labelKey: "settings.nav.tools", items: [] },
		{
			id: "extensions",
			labelKey: "settings.nav.extensions",
			items: [
				{ id: CAPABILITIES_TAB_ID, label: "Overview" },
				{ id: SKILLS_TAB_ID, label: "Skills" },
				{ id: MCP_TAB_ID, label: "MCP" },
				{ id: RESOURCES_TAB_ID, label: "Plugins & resources" },
				{ id: HOOKS_TAB_ID, label: "Hooks" },
				{ id: COMMANDS_TAB_ID, label: "Commands" },
			],
		},
		{
			id: "security",
			labelKey: "settings.nav.security",
			items: [{ id: SECURITY_TAB_ID, label: "Security Center" }],
		},
		{ id: "memory", labelKey: "settings.nav.memory", items: [] },
		{
			id: "system",
			labelKey: "settings.nav.system",
			items: [
				{ id: SSH_TAB_ID, label: "SSH Hosts" },
				{ id: UPDATES_TAB_ID, label: "Updates" },
				{ id: ADVANCED_TAB_ID, label: "Agent advanced" },
			],
		},
	];
	const owners: Record<string, SettingsNavGroupId> = {
		model: "models",
		providers: "models",
		context: "tasks",
		tasks: "tasks",
		files: "tools",
		shell: "tools",
		tools: "tools",
		memory: "memory",
	};
	for (const tab of schema?.tabs ?? []) {
		if (GENERAL_SCHEMA_TABS.has(tab.id)) continue;
		if (!schema?.entries.some(entry => entry.tab === tab.id && isSettingSupportedInGui(entry))) continue;
		groups.find(group => group.id === (owners[tab.id] ?? "system"))?.items.push(tab);
	}
	// Providers hosts live OAuth/API-key/models.yml setup even before or without protocol schema entries.
	const modelsGroup = groups.find(group => group.id === "models");
	if (modelsGroup && !modelsGroup.items.some(item => item.id === PROVIDERS_TAB_ID)) {
		modelsGroup.items.push({ id: PROVIDERS_TAB_ID, label: "Providers" });
	}
	return groups.filter(group => group.items.length > 0);
}

/** Search metadata points to existing controls; it does not create a second settings store. */
export const GUI_SETTING_SEARCH_ITEMS = [
	...GUI_DISPLAY_BOOL_FIELDS.map((id, index) => ({
		id,
		labelKey: `settings.display.${id}` as const,
		aliases: `${GUI_DISPLAY_LEGACY_PATHS[index]} display 显示 偏好`,
	})),
	{
		id: "defaultModel",
		tabId: "model" as const,
		labelKey: "settings.defaultModel.label",
		aliases: "defaultModel default model modelRoles.default 默认模型 模型 角色 модель по умолчанию โมเดลเริ่มต้น",
	},
	{
		id: "collapseLargePastes",
		labelKey: "settings.gui.collapseLargePastes",
		aliases: "collapseLargePastes paste marker fold expand 粘贴 折叠 展开 вставка",
	},
	{
		id: "askInline",
		labelKey: "settings.gui.askInline",
		aliases: "askInline ask form inline question chat modal 表单 内联 提问 对话 форма вопрос แบบฟอร์ม",
	},
	{
		id: "approvalInline",
		labelKey: "settings.gui.approvalInline",
		aliases:
			"approvalInline approval tool bash pattern inline permission chat modal 审批 批准 权限 工具 内联 对话 одобрение อนุมัติ 승인",
	},
	{
		id: "pasteMenuThreshold",
		labelKey: "settings.display.pasteMenuThreshold",
		aliases: "paste.largeMenuThreshold paste 粘贴 阈值",
	},
	{
		id: "chatImagePopup",
		labelKey: "settings.gui.chatImagePopup",
		aliases: "image preview popup attachment sidebar 图片 附件 弹窗 预览 侧栏",
	},
	{
		id: "externalTextFiles",
		labelKey: "settings.gui.textFileOpenMode",
		aliases: "text file attachment external default app preview sidebar 文本 文件 附件 默认程序 侧栏 预览",
	},
	{
		id: "linkOpenMode",
		labelKey: "settings.gui.linkOpenMode",
		aliases: "linkOpenMode link browser external panel 链接 浏览器 外链 打开方式 ссылки браузер",
	},
	{
		id: "language",
		labelKey: "lang.switch",
		aliases: "language locale english chinese russian thai korean 语言 界面语言 中文 英文 язык ภาษา 언어",
	},
	{ id: "theme", labelKey: "settings.gui.theme", aliases: "theme dark light 主题 明暗 配色" },
	{ id: "followAgentTheme", labelKey: "settings.gui.followAgentTheme", aliases: "theme override 主题 覆盖" },
	{
		id: "readability",
		labelKey: "settings.gui.readability",
		aliases: "compactDensity colorBlindMode compact density color blind 紧凑 密度 色盲",
	},
	{ id: "fontSize", labelKey: "settings.gui.fontSize", aliases: "fontSize font size 字号 字体" },
	{
		id: "composerRows",
		labelKey: "settings.gui.composerRows",
		aliases: "composer input height size lines 输入框 高度 行数 大小",
	},
	{
		id: "composerFontScale",
		labelKey: "settings.gui.composerFontScale",
		aliases: "composer input font size placeholder 输入框 字体 字号 缩放",
	},
	{
		id: "interfaceFont",
		labelKey: "settings.gui.interfaceFont",
		aliases: "interfaceFont interface font family 界面 字体 Noto Sans JP",
	},
	{ id: "codeFont", labelKey: "settings.gui.codeFont", aliases: "code font family 等宽字体 Consolas" },
	{
		id: "configEditor",
		labelKey: "settings.gui.configEditor",
		aliases: "configuration editor models.yml Sublime Text TextEdit 配置 文本编辑",
	},
	{ id: "panelDefault", labelKey: "settings.gui.panelDefault", aliases: "panelTab sidebar panel 侧栏 面板" },
	{
		id: "tabStrip",
		labelKey: "settings.gui.tabStrip",
		aliases:
			"tabWidth tabRows tabProjectName tab tabs width rows wrap project name workspace 页签 标签页 宽度 多行 项目 名称 вкладки ширина",
	},
	{
		id: "singleTabMode",
		labelKey: "settings.gui.singleTabMode",
		aliases: "singleTabMode single tab mode reuse replace session 单标签页 单标签 复用 вкладка режим",
	},
	{
		id: "sidebarQuotas",
		labelKey: "settings.gui.sidebarQuotas",
		aliases: "sidebarQuotas quota usage limit sidebar 配额 用量 侧边栏 квоты",
	},
	{
		id: "sidebarSessionModel",
		labelKey: "settings.gui.sidebarSessionModel",
		aliases: "sidebarSessionModel sidebar session model badge name 侧边栏 会话列表 模型名称 模型 标签 модель โมเดล",
	},
	{
		id: "confirmSessionDelete",
		labelKey: "settings.gui.confirmSessionDelete",
		aliases: "confirmSessionDelete delete drop confirm session 删除 确认 会话 удалить подтверждение ลบ",
	},
	{
		id: "closeToTray",
		labelKey: "settings.gui.closeToTray",
		aliases:
			"closeToTray tray minimize close hide background quit 托盘 关闭 最小化 后台 退出 трей свернуть закрыть ถาดระบบ ซ่อน 트레이 닫기",
	},
	{
		id: "hardwareAcceleration",
		labelKey: "settings.gui.hardwareAcceleration",
		aliases:
			"hardwareAcceleration gpu software rendering swiftshader fallback acceleration graphics 硬件加速 显卡 软件渲染 图形加速 аппаратное ускорение программный рендеринг ฮาร์ดแวร์ ซอฟต์แวร์ 하드웨어 가속 소프트웨어",
	},
	{
		id: "settingsTransfer",
		labelKey: "settings.transfer.title",
		aliases:
			"settingsTransfer sync export import backup json migrate transfer 同步 导出 导入 备份 迁移 экспорт импорт синхронизация นำเข้า ส่งออก ซิงค์",
	},
	{
		id: "notifications",
		labelKey: "settings.gui.notifications",
		aliases: "notifications notify focused focus 通知 聚焦 前台 уведомления фокус",
	},
	{
		id: "notificationBadges",
		labelKey: "settings.gui.notificationBadges",
		aliases:
			"notificationBadges badge badges dot unread red bell 红点 未读 角标 徽标 通知 铃铛 индикаторы значки точка непрочитанные 배지 점 읽지 않은 จุดแดง แจ้งเตือน ยังไม่ได้อ่าน",
	},
	{
		id: "thinkingExpanded",
		labelKey: "settings.gui.thinkingExpanded",
		aliases: "thinkingExpanded reasoning thinking 思考 推理",
	},
	{
		id: "autoCollapseProcess",
		labelKey: "settings.gui.autoCollapseProcess",
		aliases: "autoCollapseProcess reasoning thinking process collapse fold 自动折叠 推理 过程 сворачивать",
	},
	{
		id: "transcriptDetail",
		labelKey: "settings.gui.transcriptDetail",
		aliases: "transcriptDetail tools detail transcript 对话 工具 过程",
	},
	{
		id: "chatWidth",
		labelKey: "settings.gui.chatWidth",
		aliases: "chatWidth width fluid full wide layout reading column 宽度 宽屏 全宽 流式 布局 ширина",
	},
	{ id: "lineNumbers", labelKey: "codeblock.lineNumbers", aliases: "codeLineNumbers code lines 代码 行号" },
	{
		id: "proxy",
		labelKey: "settings.gui.proxy",
		aliases: "proxyUrl proxyDirect proxy socks network direct bypass 代理 网络 直连 绕过",
		tabId: ADVANCED_TAB_ID,
	},
	{
		id: "shortcuts",
		tabId: SHORTCUTS_TAB_ID,
		labelKey: "settings.tabs.shortcuts",
		aliases:
			"keymapOverrides keymapDisabled keyboard shortcuts hotkeys keybindings keys 快捷键 键盘 按键 горячие клавиши сочетания",
	},
	{
		id: "launch",
		tabId: ADVANCED_TAB_ID,
		labelKey: "settings.launch.title",
		aliases: "launchProfiles launch systemPrompt profile sessionDir 启动 参数 工作区",
	},
] as const;

export function matchesGuiSettingSearch(item: (typeof GUI_SETTING_SEARCH_ITEMS)[number], query: string): boolean {
	const tokens = query.normalize("NFKC").trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return false;
	const haystack = [item.id, ...localizedLabels(item.labelKey), item.aliases]
		.join(" ")
		.normalize("NFKC")
		.toLowerCase();
	return tokens.every(token => haystack.includes(token));
}
