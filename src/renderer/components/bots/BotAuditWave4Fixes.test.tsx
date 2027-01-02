import { parseHTML } from "linkedom";
import { act, type ReactElement, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	BotAttachment,
	BotFileEntry,
	BotGroup,
	BotMemoryItem,
	BotMessage,
	BotProfile,
	BotThread,
} from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { useSettingsStore } from "../../stores/settings";
import { useToastStore } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { BotMessageAttachments, detectArtifactPreviewKind, parseCsvPreview } from "./BotAttachments";
import { BotChatPanel } from "./BotChatPanel";
import { BotComputerPanel } from "./BotComputerPanel";
import { BotMemoryPanel } from "./BotMemoryPanel";
import { BotRosterSidebar } from "./BotRosterSidebar";
import { BotTerminalPane } from "./BotTerminalPane";
import { useBotDictation } from "./bot-chat-helpers";
import { BotWorkspaceActiveContext } from "./bot-workspace-context";
import { GroupChatPanel } from "./GroupChatPanel";

const { document, window, Event, CustomEvent, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.CustomEvent = CustomEvent;
globals.HTMLElement = HTMLElement;
globals.Element = Element;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;
globals.requestAnimationFrame = (cb: FrameRequestCallback) => {
	cb(0);
	return 1;
};
globals.cancelAnimationFrame = () => {};
globals.ResizeObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
globals.IntersectionObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};

const initialBotState = useBotHostStore.getState();
const initialUiState = useUiStore.getState();
const initialSettingsState = useSettingsStore.getState();
let container: HTMLDivElement | null = null;
let root: Root | null = null;

function getReactProps(el: Element | null): Record<string, unknown> {
	if (!el) return {};
	const key = Object.getOwnPropertyNames(el).find(k => k.startsWith("__reactProps$"));
	return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) : {};
}

function setReactControlValue(
	el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null,
	value: string,
): void {
	if (!el) return;
	const props = getReactProps(el) as {
		onChange?: (e: { target: { value: string }; currentTarget: { value: string } }) => void;
	};
	if (el.tagName !== "SELECT") {
		el.value = value;
	}
	props.onChange?.({ target: { value }, currentTarget: { value } });
}

async function mount(element: ReactElement, active = true): Promise<void> {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	await act(async () => {
		root?.render(
			<I18nProvider>
				<BotWorkspaceActiveContext.Provider value={active}>{element}</BotWorkspaceActiveContext.Provider>
			</I18nProvider>,
		);
		await Promise.resolve();
	});
}

async function click(el: Element | null): Promise<void> {
	expect(el).not.toBeNull();
	await act(async () => {
		const props = getReactProps(el) as {
			onClick?: (e: { preventDefault: () => void; stopPropagation: () => void }) => void;
		};
		if (props.onClick) {
			props.onClick({ preventDefault() {}, stopPropagation() {} });
		} else {
			(el as HTMLElement).click();
		}
		await Promise.resolve();
	});
}

async function submitForm(form: HTMLFormElement | null): Promise<void> {
	expect(form).not.toBeNull();
	await act(async () => {
		const props = getReactProps(form) as {
			onSubmit?: (e: { preventDefault: () => void; stopPropagation: () => void }) => void;
		};
		props.onSubmit?.({ preventDefault() {}, stopPropagation() {} });
		await Promise.resolve();
	});
}

function makeBot(overrides: Partial<BotProfile> = {}): BotProfile {
	const now = Date.now();
	return {
		id: "bot-chief",
		name: "Chief",
		avatar: "🤖",
		role: "Coordinator",
		instructions: "",
		model: "claude-sonnet-4-5",
		engine: "omp",
		avatarColor: "#6366f1",
		avatarShape: "orb",
		status: "ready",
		isMain: true,
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

function makeGroup(overrides: Partial<BotGroup> = {}): BotGroup {
	const now = Date.now();
	return {
		id: "grp-1",
		name: "Core Team",
		notice: "Daily sync",
		memberIds: ["bot-chief", "bot-worker"],
		adminBotId: "bot-chief",
		ownerBotId: "bot-chief",
		mode: "admin",
		workDir: null,
		kind: "persistent",
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

function toBase64(text: string): string {
	const bytes = new TextEncoder().encode(text);
	let bin = "";
	for (let i = 0; i < bytes.length; i += 1) {
		bin += String.fromCharCode(bytes[i]!);
	}
	return btoa(bin);
}

function DecoupledSttHarness() {
	const ref = useRef<HTMLTextAreaElement>(null);
	const [draft, setDraft] = useState("");
	const { dictation, canDictate } = useBotDictation({
		rpc: {} as never,
		tabId: null,
		textareaRef: ref,
		send: vi.fn(),
		getDraft: () => draft,
		setDraft,
	});
	return (
		<div>
			<textarea ref={ref} value={draft} onChange={e => setDraft(e.target.value)} />
			<button type="button" data-decoupled-mic="" data-can={String(canDictate)} onClick={dictation.toggle}>
				Mic
			</button>
		</div>
	);
}

afterEach(async () => {
	vi.restoreAllMocks();
	if (root) {
		await act(async () => {
			root?.unmount();
			await Promise.resolve();
		});
		root = null;
	}
	container?.remove();
	container = null;
	document.body.innerHTML = "";
	useBotHostStore.setState(initialBotState, true);
	useUiStore.setState(initialUiState, true);
	useSettingsStore.setState(initialSettingsState, true);
	useToastStore.setState({ toasts: [] });
});

describe("Wave 4 Audit UI Closures (frontend-ui)", () => {
	it("#95: BotTerminalPane preserves live PTY across workspaceActive switches and guards Terminal Search Enter on IME", async () => {
		const openTerminal = vi.fn(async () => ({
			sessionId: "pty-persist-1",
			botId: "bot-chief",
			cols: 80,
			rows: 22,
		}));
		const closeTerminal = vi.fn(async () => ({ ok: true }));
		const onTerminalEvent = vi.fn(() => () => {});

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			openTerminal,
			closeTerminal,
			onTerminalEvent,
		});

		await mount(<BotTerminalPane botId="bot-chief" />, true);
		expect(openTerminal).toHaveBeenCalledTimes(1);
		expect(closeTerminal).not.toHaveBeenCalled();

		// Switching away from Bots workspace must NOT kill or reopen the PTY.
		await act(async () => {
			root?.render(
				<I18nProvider>
					<BotWorkspaceActiveContext.Provider value={false}>
						<BotTerminalPane botId="bot-chief" />
					</BotWorkspaceActiveContext.Provider>
				</I18nProvider>,
			);
			await Promise.resolve();
		});
		expect(closeTerminal).not.toHaveBeenCalled();

		await act(async () => {
			root?.render(
				<I18nProvider>
					<BotWorkspaceActiveContext.Provider value={true}>
						<BotTerminalPane botId="bot-chief" />
					</BotWorkspaceActiveContext.Provider>
				</I18nProvider>,
			);
			await Promise.resolve();
		});
		expect(openTerminal).toHaveBeenCalledTimes(1);
		expect(closeTerminal).not.toHaveBeenCalled();

		// Open terminal search and verify IME Escape does not close search and non-IME Escape stops propagation (UX-D07).
		await click(document.querySelector("[data-bot-terminal-search-toggle]"));
		const searchInput = document.querySelector<HTMLInputElement>("[data-bot-terminal-search-input]");
		expect(searchInput).not.toBeNull();
		expect(searchInput?.hasAttribute("data-owns-escape")).toBe(true);
		await act(async () => {
			setReactControlValue(searchInput, "中文");
			await Promise.resolve();
		});
		const preventDefaultIme = vi.fn();
		await act(async () => {
			const props = getReactProps(searchInput) as { onKeyDown?: (e: object) => void };
			props.onKeyDown?.({
				key: "Escape",
				shiftKey: false,
				preventDefault: preventDefaultIme,
				stopPropagation: vi.fn(),
				nativeEvent: { key: "Escape", isComposing: true },
			});
		});
		expect(preventDefaultIme).not.toHaveBeenCalled();
		expect(document.querySelector("[data-bot-terminal-search-input]")).not.toBeNull();

		const preventDefaultEsc = vi.fn();
		const stopPropEsc = vi.fn();
		await act(async () => {
			const props = getReactProps(searchInput) as { onKeyDown?: (e: object) => void };
			props.onKeyDown?.({
				key: "Escape",
				shiftKey: false,
				preventDefault: preventDefaultEsc,
				stopPropagation: stopPropEsc,
				nativeEvent: { key: "Escape", isComposing: false, stopImmediatePropagation: vi.fn() },
			});
		});
		expect(preventDefaultEsc).toHaveBeenCalledTimes(1);
		expect(stopPropEsc).toHaveBeenCalledTimes(1);
		expect(document.querySelector("[data-bot-terminal-search-input]")).toBeNull();

		// Unmounting closes the PTY cleanly.
		await act(async () => {
			root?.unmount();
			root = null;
			await Promise.resolve();
		});
		expect(closeTerminal).toHaveBeenCalledWith("pty-persist-1");
	});

	it("#95: BotComputerPanel disables PTY on stopped bot, updates descendant selectedFile on folder rename, and closes create input on Escape", async () => {
		const stoppedBot = makeBot({ id: "bot-stop", name: "StoppedBot", status: "stopped" });
		const entries: BotFileEntry[] = [
			{ name: "src", path: "src", kind: "dir", size: 0, updatedAt: Date.now() },
			{ name: "index.ts", path: "src/index.ts", kind: "file", size: 12, updatedAt: Date.now() },
		];
		const openTerminal = vi.fn(async () => ({ sessionId: "pty-nope", botId: "bot-stop", cols: 80, rows: 22 }));
		const renameFile = vi.fn(async () => true);
		const readFile = vi.fn(async () => "export {};");
		const writeFile = vi.fn(async () => {});
		const listFiles = vi.fn(async () => entries);

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [stoppedBot],
			filesCache: { [stoppedBot.id]: { ".": entries } },
			openTerminal,
			renameFile,
			readFile,
			writeFile,
			listFiles,
		});

		await mount(<BotComputerPanel bot={stoppedBot} onOpenSettings={vi.fn()} />);

		// Stopped bot must NOT open a PTY session when expanding Interactive PTY.
		await click(document.querySelector("[data-bot-pty-toggle]"));
		expect(openTerminal).not.toHaveBeenCalled();
		expect(document.querySelector('[data-bot-terminal-status="disconnected"]')).not.toBeNull();

		// Escape dismisses [data-files-create-input].
		await click(document.querySelector("[data-files-new-file]"));
		const createInput = document.querySelector<HTMLInputElement>("[data-files-create-input]");
		expect(createInput).not.toBeNull();
		await act(async () => {
			const props = getReactProps(createInput) as { onKeyDown?: (e: object) => void };
			props.onKeyDown?.({
				key: "Escape",
				preventDefault: vi.fn(),
				nativeEvent: { key: "Escape", isComposing: false },
			});
		});
		expect(document.querySelector("[data-files-create-input]")).toBeNull();

		// Open descendant file "src/index.ts", then rename folder "src" -> "lib", then save -> writes to "lib/index.ts"!
		const fileBtn = [
			...document.querySelectorAll<HTMLButtonElement>('[data-bot-file-entry="src/index.ts"] button'),
		][0];
		await click(fileBtn ?? null);
		await click(document.querySelector('[data-file-rename="src"]'));
		await act(async () => {
			setReactControlValue(document.querySelector<HTMLInputElement>("[data-file-rename-input]"), "lib");
			await Promise.resolve();
		});
		await submitForm(document.querySelector<HTMLFormElement>("[data-file-rename-form]"));
		expect(renameFile).toHaveBeenCalledWith("bot-stop", "src", "lib");

		const editor = document.querySelector<HTMLTextAreaElement>("textarea");
		expect(editor).not.toBeNull();
		await act(async () => {
			setReactControlValue(editor, "export const x = 1;");
			await Promise.resolve();
		});
		const saveBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
			b => b.textContent?.trim() === "Write",
		);
		await click(saveBtn ?? null);
		expect(writeFile).toHaveBeenCalledWith("bot-stop", "lib/index.ts", "export const x = 1;");
	});

	it("#95: GroupChatPanel renders inline error inside Start Roundtable modal and supports Backspace + clamping on maxRounds", async () => {
		const chief = makeBot({ id: "bot-chief", name: "Chief", isMain: true });
		const worker = makeBot({ id: "bot-worker", name: "Worker", isMain: false });
		const group = makeGroup();
		const startGroupSession = vi.fn(async () => {
			throw new Error("Active session already running (409)");
		});

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [chief, worker],
			groups: [group],
			groupMessages: { [group.id]: [] },
			groupMessagesLoaded: { [group.id]: true },
			startGroupSession,
		});

		await mount(<GroupChatPanel group={group} />);
		await click(document.querySelector("[data-group-start-roundtable]"));

		const roundsInput = document.querySelector<HTMLInputElement>("[data-roundtable-max-rounds]");
		expect(roundsInput?.value).toBe("3");
		// Backspace to empty string must NOT snap back immediately.
		await act(async () => {
			setReactControlValue(roundsInput, "");
			await Promise.resolve();
		});
		expect(document.querySelector<HTMLInputElement>("[data-roundtable-max-rounds]")?.value).toBe("");

		// Typing "5" works cleanly (no "35" trap).
		await act(async () => {
			setReactControlValue(roundsInput, "5");
			await Promise.resolve();
		});
		expect(document.querySelector<HTMLInputElement>("[data-roundtable-max-rounds]")?.value).toBe("5");

		await act(async () => {
			setReactControlValue(document.querySelector<HTMLInputElement>("[data-roundtable-topic]"), "Design sync");
			await Promise.resolve();
		});
		await submitForm(document.querySelector<HTMLFormElement>("[data-group-roundtable-modal]"));
		expect(startGroupSession).toHaveBeenCalledWith(group.id, {
			topic: "Design sync",
			openingMessage: undefined,
			maxRounds: 5,
			participantIds: ["bot-chief", "bot-worker"],
		});

		// Error must render visibly INSIDE the modal form.
		const modalForm = document.querySelector("[data-group-roundtable-modal]");
		expect(modalForm?.textContent).toContain("Active session already running (409)");
	});

	it("#95: BotRosterSidebar prevents duplicate Stop/Start and Clone calls on rapid double-click", async () => {
		const chief = makeBot({ id: "bot-chief", name: "Chief", isMain: true, status: "ready" });
		const stopDeferred = Promise.withResolvers<BotProfile | null>();
		const cloneDeferred = Promise.withResolvers<BotProfile>();
		const stopBot = vi.fn(() => stopDeferred.promise);
		const cloneBot = vi.fn(() => cloneDeferred.promise);

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [chief],
			stopBot,
			cloneBot,
		});

		await mount(<BotRosterSidebar onOpenCreateBot={vi.fn()} onOpenCreateGroup={vi.fn()} onOpenSettings={vi.fn()} />);

		const stopBtn = document.querySelector('[data-bot-row-stop-start="bot-chief"]');
		const cloneBtn = document.querySelector('[data-bot-row-clone="bot-chief"]');
		await click(stopBtn);
		await click(stopBtn);
		expect(stopBot).toHaveBeenCalledTimes(1);

		await click(cloneBtn);
		await click(cloneBtn);
		expect(cloneBot).toHaveBeenCalledTimes(1);

		await act(async () => {
			stopDeferred.resolve({ ...chief, status: "stopped" });
			cloneDeferred.resolve(makeBot({ id: "bot-copy", name: "Chief copy", isMain: false }));
			await Promise.resolve();
		});
	});

	it("#94 §5: BotAttachments renders rich inline previews for .md, .csv, safe <img> .svg, .pdf, and sandbox='' .html", async () => {
		expect(detectArtifactPreviewKind({ name: "report.md", mimeType: "text/markdown" })).toBe("markdown");
		expect(detectArtifactPreviewKind({ name: "metrics.csv", mimeType: "text/csv" })).toBe("csv");
		expect(detectArtifactPreviewKind({ name: "chart.svg", mimeType: "image/svg+xml" })).toBe("svg");
		expect(detectArtifactPreviewKind({ name: "deck.pdf", mimeType: "application/pdf" })).toBe("pdf");
		expect(detectArtifactPreviewKind({ name: "page.html", mimeType: "text/html" })).toBe("html");
		expect(detectArtifactPreviewKind({ name: "archive.zip", mimeType: "application/zip" })).toBeNull();

		const parsedCsv = parseCsvPreview('Name,Notes\n"Alpha, Inc.","Line ""A"""\nBeta,Plain\n', { maxRows: 1 });
		expect(parsedCsv.headers).toEqual(["Name", "Notes"]);
		expect(parsedCsv.rows).toEqual([["Alpha, Inc.", 'Line "A"']]);
		expect(parsedCsv.truncated).toBe(true);
		expect(parsedCsv.totalRows).toBe(2);

		const readFile = vi.fn(async () => "# Workspace Report\nLoaded via readFile.");
		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			readFile,
		});

		const attachments: BotAttachment[] = [
			{
				id: "att-md",
				kind: "file",
				name: "summary.md",
				mimeType: "text/markdown",
				size: 32,
				data: toBase64("# Quarterly Summary\nAll green."),
			},
			{
				id: "att-md-path",
				kind: "file",
				name: "workspace-report.md",
				mimeType: "text/markdown",
				size: 42,
				path: "reports/workspace-report.md",
			},
			{
				id: "att-csv",
				kind: "file",
				name: "scores.csv",
				mimeType: "text/csv",
				size: 40,
				data: toBase64("Model,Score\nClaude,99\nGemini,98"),
			},
			{
				id: "att-svg",
				kind: "file",
				name: "diagram.svg",
				mimeType: "image/svg+xml",
				size: 80,
				data: toBase64('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
			},
			{
				id: "att-pdf",
				kind: "file",
				name: "deck.pdf",
				mimeType: "application/pdf",
				size: 64,
				data: toBase64("%PDF-1.4\n%%EOF"),
			},
			{
				id: "att-html",
				kind: "file",
				name: "preview.html",
				mimeType: "text/html",
				size: 64,
				data: toBase64("<h1>Sandboxed</h1><script>window.__bad=1</script>"),
			},
		];

		await mount(<BotMessageAttachments attachments={attachments} botId="bot-chief" />);

		// Markdown preview (inline data)
		await click(document.querySelector('[data-bot-attachment-preview="att-md"]'));
		expect(
			document.querySelector('[data-bot-artifact-preview-modal="att-md"] [data-artifact-preview-kind="markdown"]')
				?.textContent,
		).toContain("Quarterly Summary");
		await click(document.querySelector('[role="dialog"] button[aria-label="Close"]'));

		// Markdown preview (workspace path via readFile returning string)
		await click(document.querySelector('[data-bot-attachment-preview="att-md-path"]'));
		expect(readFile).toHaveBeenCalledWith("bot-chief", "reports/workspace-report.md");
		expect(
			document.querySelector(
				'[data-bot-artifact-preview-modal="att-md-path"] [data-artifact-preview-kind="markdown"]',
			)?.textContent,
		).toContain("Workspace Report");
		await click(document.querySelector('[role="dialog"] button[aria-label="Close"]'));

		// CSV table preview
		await click(document.querySelector('[data-bot-attachment-preview="att-csv"]'));
		const csvPreview = document.querySelector(
			'[data-bot-artifact-preview-modal="att-csv"] [data-artifact-preview-kind="csv"]',
		);
		expect(csvPreview?.querySelector("table")).not.toBeNull();
		expect(csvPreview?.textContent).toContain("Claude");
		await click(document.querySelector('[role="dialog"] button[aria-label="Close"]'));

		// SVG rendered strictly via <img> (never inline <svg> or <script>)
		await click(document.querySelector('[data-bot-attachment-preview="att-svg"]'));
		const svgPreview = document.querySelector(
			'[data-bot-artifact-preview-modal="att-svg"] [data-artifact-preview-kind="svg"]',
		);
		expect(svgPreview?.querySelector("img")?.getAttribute("src")).toContain("data:image/svg+xml;base64,");
		expect(svgPreview?.querySelector("script")).toBeNull();
		await click(document.querySelector('[role="dialog"] button[aria-label="Close"]'));

		// PDF preview
		await click(document.querySelector('[data-bot-attachment-preview="att-pdf"]'));
		const pdfIframe = document.querySelector<HTMLIFrameElement>(
			'[data-bot-artifact-preview-modal="att-pdf"] [data-artifact-preview-kind="pdf"] iframe',
		);
		expect(pdfIframe?.getAttribute("src")).toContain("data:application/pdf;base64,");
		await click(document.querySelector('[role="dialog"] button[aria-label="Close"]'));

		// HTML rendered strictly via <iframe sandbox="">
		await click(document.querySelector('[data-bot-attachment-preview="att-html"]'));
		const htmlIframe = document.querySelector<HTMLIFrameElement>(
			'[data-bot-artifact-preview-modal="att-html"] [data-artifact-preview-kind="html"] iframe',
		);
		expect(htmlIframe).not.toBeNull();
		expect(htmlIframe?.getAttribute("sandbox")).toBe("");
		expect(htmlIframe?.getAttribute("srcdoc") ?? htmlIframe?.getAttribute("srcDoc") ?? "").toContain(
			"<h1>Sandboxed</h1>",
		);
		await click(document.querySelector('[role="dialog"] button[aria-label="Close"]'));
	});

	it("#110 P1 security: BotAttachments forces canonical PDF/SVG MIME and rejects unsafe previewUrl schemes", async () => {
		const attachments: BotAttachment[] = [
			{
				id: "att-pdf-spoof",
				kind: "file",
				name: "spoof.pdf",
				mimeType: "text/html",
				size: 32,
				data: toBase64("<script>alert(1)</script>"),
			},
			{
				id: "att-pdf-js-url",
				kind: "file",
				name: "evil-js.pdf",
				mimeType: "application/pdf",
				size: 32,
				previewUrl: "javascript:alert(1)",
			},
			{
				id: "att-pdf-html-url",
				kind: "file",
				name: "evil-data.pdf",
				mimeType: "application/pdf",
				size: 32,
				previewUrl: "data:text/html,<script>alert(1)</script>",
			},
			{
				id: "att-svg-spoof",
				kind: "file",
				name: "spoof.svg",
				mimeType: "text/html",
				size: 32,
				data: toBase64("<svg><script>alert(1)</script></svg>"),
			},
			{
				id: "att-svg-js-url",
				kind: "file",
				name: "evil-svg.svg",
				mimeType: "image/svg+xml",
				size: 32,
				previewUrl: "javascript:alert(1)",
			},
		];

		await mount(<BotMessageAttachments attachments={attachments} botId="bot-chief" />);

		// Spoofed PDF with text/html mimeType MUST force data:application/pdf;base64,... (never data:text/html)
		await click(document.querySelector('[data-bot-attachment-preview="att-pdf-spoof"]'));
		const spoofPdfIframe = document.querySelector<HTMLIFrameElement>(
			'[data-bot-artifact-preview-modal="att-pdf-spoof"] [data-artifact-preview-kind="pdf"] iframe',
		);
		expect(spoofPdfIframe).not.toBeNull();
		expect(spoofPdfIframe?.getAttribute("src")).toMatch(/^data:application\/pdf;base64,/);
		expect(spoofPdfIframe?.getAttribute("src")).not.toContain("text/html");
		await click(document.querySelector('[role="dialog"] button[aria-label="Close"]'));

		// javascript: previewUrl on PDF MUST be rejected (no iframe rendered)
		await click(document.querySelector('[data-bot-attachment-preview="att-pdf-js-url"]'));
		expect(document.querySelector('[data-bot-artifact-preview-modal="att-pdf-js-url"] iframe')).toBeNull();
		expect(document.querySelector('[data-bot-artifact-preview-modal="att-pdf-js-url"]')?.textContent).toContain(
			"Preview unavailable",
		);
		await click(document.querySelector('[role="dialog"] button[aria-label="Close"]'));

		// data:text/html previewUrl on PDF MUST be rejected (no iframe rendered)
		await click(document.querySelector('[data-bot-attachment-preview="att-pdf-html-url"]'));
		expect(document.querySelector('[data-bot-artifact-preview-modal="att-pdf-html-url"] iframe')).toBeNull();
		await click(document.querySelector('[role="dialog"] button[aria-label="Close"]'));

		// Spoofed SVG with text/html mimeType MUST force data:image/svg+xml;base64,... inside <img>
		await click(document.querySelector('[data-bot-attachment-preview="att-svg-spoof"]'));
		const spoofSvgImg = document.querySelector<HTMLImageElement>(
			'[data-bot-artifact-preview-modal="att-svg-spoof"] [data-artifact-preview-kind="svg"] img',
		);
		expect(spoofSvgImg?.getAttribute("src")).toMatch(/^data:image\/svg\+xml;base64,/);
		expect(spoofSvgImg?.getAttribute("src")).not.toContain("text/html");
		await click(document.querySelector('[role="dialog"] button[aria-label="Close"]'));

		// javascript: previewUrl on SVG MUST be rejected (no <img> rendered)
		await click(document.querySelector('[data-bot-attachment-preview="att-svg-js-url"]'));
		expect(document.querySelector('[data-bot-artifact-preview-modal="att-svg-js-url"] img')).toBeNull();
		await click(document.querySelector('[role="dialog"] button[aria-label="Close"]'));
	});

	it("#121 RT4-06: BotImageAttachment rejects unsafe previewUrl/mimeType and local PDF previews load via downloadFile", async () => {
		const createdBlobs: Blob[] = [];
		const origCreateObjectURL = URL.createObjectURL;
		const origRevokeObjectURL = URL.revokeObjectURL;
		URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
			if (blob instanceof Blob) createdBlobs.push(blob);
			return `blob:mock-${createdBlobs.length}`;
		});
		URL.revokeObjectURL = vi.fn();

		try {
			const downloadFile = vi.fn(async () => new Blob(["%PDF-1.4\n%%EOF"], { type: "text/html" }));
			useBotHostStore.setState({
				...initialBotState,
				hostMode: "local",
				connected: true,
				connectionState: "connected",
				downloadFile,
			});

			const attachments: BotAttachment[] = [
				{
					id: "img-js-url",
					kind: "image",
					name: "evil.png",
					mimeType: "image/png",
					size: 16,
					previewUrl: "javascript:alert(1)",
				},
				{
					id: "img-html-url",
					kind: "image",
					name: "evil2.png",
					mimeType: "image/png",
					size: 16,
					previewUrl: "data:text/html,<script>alert(1)</script>",
				},
				{
					id: "img-spoof-mime",
					kind: "image",
					name: "photo.png",
					mimeType: "text/html",
					size: 16,
					data: toBase64("fake-png-bytes"),
				},
				{
					id: "local-pdf-path",
					kind: "file",
					name: "quarterly.pdf",
					mimeType: "application/pdf",
					size: 64,
					path: "/tmp/bot-chief/attachments/quarterly.pdf",
				},
			];

			await mount(<BotMessageAttachments attachments={attachments} botId="bot-chief" />);

			// Unsafe image previewUrls must NOT render any <img> with javascript: or data:text/html
			const renderedImgSrcs = [...document.querySelectorAll<HTMLImageElement>("img")].map(
				img => img.getAttribute("src") ?? "",
			);
			expect(renderedImgSrcs.some(src => src.startsWith("javascript:") || src.includes("text/html"))).toBe(false);
			// Spoofed image mimeType falls back to canonical data:image/png;base64,...
			expect(renderedImgSrcs.some(src => src.startsWith("data:image/png;base64,"))).toBe(true);

			// Local path-backed PDF preview uses downloadFile and forces canonical application/pdf Blob type
			await click(document.querySelector('[data-bot-attachment-preview="local-pdf-path"]'));
			expect(downloadFile).toHaveBeenCalledWith("bot-chief", "/tmp/bot-chief/attachments/quarterly.pdf");
			const localPdfIframe = document.querySelector<HTMLIFrameElement>(
				'[data-bot-artifact-preview-modal="local-pdf-path"] [data-artifact-preview-kind="pdf"] iframe',
			);
			expect(localPdfIframe).not.toBeNull();
			expect(localPdfIframe?.getAttribute("src")).toMatch(/^blob:mock-/);
			expect(createdBlobs.at(-1)?.type).toBe("application/pdf");
		} finally {
			URL.createObjectURL = origCreateObjectURL;
			URL.revokeObjectURL = origRevokeObjectURL;
		}
	});

	it("#94 §5: BotChatPanel Edit & Fork branches before the edited turn and submits onto the new branch", async () => {
		const chief = makeBot({ id: "bot-chief", name: "Chief", isMain: true });
		const now = Date.now();
		const m1: BotMessage = {
			id: "m-1",
			botId: chief.id,
			role: "user",
			content: "First question",
			runId: "r-1",
			createdAt: now - 30_000,
		};
		const m2: BotMessage = {
			id: "m-2",
			botId: chief.id,
			role: "assistant",
			content: "First answer",
			runId: "r-1",
			createdAt: now - 20_000,
		};
		const m3: BotMessage = {
			id: "m-3",
			botId: chief.id,
			role: "user",
			content: "Second question",
			runId: "r-2",
			createdAt: now - 10_000,
		};
		const forkedThread: BotThread = {
			id: "thread-fork-1",
			botId: chief.id,
			title: "Forked branch",
			branchMessageId: "m-2",
			parentThreadId: null,
			archived: false,
			createdAt: now,
			updatedAt: now,
		};
		const createBranch = vi.fn(async () => forkedThread);
		const sendMessage = vi.fn(async () => {});

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [chief],
			messages: { [chief.id]: [m1, m2, m3] },
			messagesLoadedByBot: { [chief.id]: true },
			createBranch,
			sendMessage,
		});

		await mount(<BotChatPanel bot={chief} />);

		// Editing m-3 (which follows m-2) activates Edit & Fork anchored at m-2.
		const editButtons = [...document.querySelectorAll<HTMLButtonElement>('button[aria-label="Edit & resend"]')];
		expect(editButtons.length).toBe(2);
		await click(editButtons[1] ?? null);
		expect(document.querySelector('[data-bot-edit-fork-banner="m-2"]')).not.toBeNull();

		const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
		await act(async () => {
			setReactControlValue(textarea, "Revised second question");
			await Promise.resolve();
		});
		await click(document.querySelector('button[aria-label="Send message"]'));
		expect(createBranch).toHaveBeenCalledWith("bot-chief", "m-2");
		expect(sendMessage).toHaveBeenCalledWith("bot-chief", "Revised second question", undefined, "thread-fork-1");

		// Editing m-1 (first message, no predecessor) falls back gracefully to draft copy without fork banner.
		await click(editButtons[0] ?? null);
		expect(document.querySelector("[data-bot-edit-fork-banner]")).toBeNull();
	});

	it("#94 §5: BotMemoryPanel Memory V2 Inspector filters by kind, toggles history, displays trust/source/confidence, and navigates links & supersedes", async () => {
		const now = Date.now();
		const oldMem: BotMemoryItem = {
			id: "mem-old-1",
			scope: "bot",
			scopeId: "bot-chief",
			content: "Use Postgres 15",
			kind: "decision",
			pinned: false,
			author: "chief",
			invalidatedAt: "2027-01-01T10:00:00Z",
			sourceKind: "chat",
			trustLevel: "trusted_user",
			confidence: 0.92,
			createdAt: now - 20_000,
			updatedAt: now - 20_000,
		};
		const newMem: BotMemoryItem = {
			id: "mem-new-2",
			scope: "bot",
			scopeId: "bot-chief",
			content: "Upgraded to Postgres 17",
			kind: "decision",
			pinned: true,
			author: "chief",
			supersedesId: "mem-old-1",
			sourceKind: "local_git",
			trustLevel: "trusted_local",
			confidence: 0.88,
			links: ["mem-fact-3"],
			createdAt: now - 10_000,
			updatedAt: now - 10_000,
		};
		const linkedFact: BotMemoryItem = {
			id: "mem-fact-3",
			scope: "bot",
			scopeId: "bot-chief",
			content: "DB port is 5432",
			kind: "fact",
			pinned: false,
			author: "chief",
			sourceKind: "web",
			trustLevel: "untrusted_external",
			confidence: 0.64,
			createdAt: now - 5_000,
			updatedAt: now - 5_000,
		};

		const listMemories = vi.fn(async (filter?: { includeInvalidated?: boolean; kind?: string }) => {
			const all = filter?.includeInvalidated ? [newMem, linkedFact, oldMem] : [newMem, linkedFact];
			return filter?.kind ? all.filter(item => item.kind === filter.kind) : all;
		});

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			listMemories,
		});

		await mount(<BotMemoryPanel botId="bot-chief" />);

		expect(document.querySelector('[data-memory-source-kind="local_git"]')).not.toBeNull();
		expect(document.querySelector('[data-memory-trust-level="trusted_local"]')).not.toBeNull();
		expect(document.querySelector('[data-memory-confidence="mem-new-2"]')?.textContent).toContain("88%");

		// Kind filter narrows list & passes kind to listMemories
		await click(document.querySelector('[data-memory-kind-filter="decision"]'));
		expect(listMemories).toHaveBeenLastCalledWith(
			expect.objectContaining({ scope: "bot", scopeId: "bot-chief", kind: "decision" }),
		);
		expect(document.querySelector('[data-memory-item="mem-fact-3"]')).toBeNull();

		// Clicking supersedes lineage pill enables includeInvalidated history and highlights the superseded memory
		await click(document.querySelector('[data-memory-supersedes="mem-old-1"]'));
		expect(listMemories).toHaveBeenLastCalledWith(
			expect.objectContaining({ scope: "bot", scopeId: "bot-chief", includeInvalidated: true }),
		);
		expect(document.querySelector('[data-memory-invalidated="mem-old-1"]')).not.toBeNull();
		expect(document.querySelector('[data-memory-item="mem-old-1"]')?.getAttribute("data-memory-highlighted")).toBe(
			"true",
		);

		// Clicking A-MEM link highlights linked memory
		await click(document.querySelector('[data-memory-link="mem-fact-3"]'));
		expect(document.querySelector('[data-memory-item="mem-fact-3"]')?.getAttribute("data-memory-highlighted")).toBe(
			"true",
		);
	});

	it("#94 §5: useBotDictation surfaces friendly unavailable toast when tabId is null and SpeechRecognition is absent", async () => {
		const origSR = Object.getOwnPropertyDescriptor(window, "SpeechRecognition");
		const origWebkitSR = Object.getOwnPropertyDescriptor(window, "webkitSpeechRecognition");
		Reflect.deleteProperty(window, "SpeechRecognition");
		Reflect.deleteProperty(window, "webkitSpeechRecognition");
		try {
			useSettingsStore.setState({ sttEnabled: true });
			await mount(<DecoupledSttHarness />);

			const mic = document.querySelector("[data-decoupled-mic]");
			expect(mic?.getAttribute("data-can")).toBe("true");
			await click(mic);
			expect(useToastStore.getState().toasts.some(item => item.message.includes("speech recognition"))).toBe(true);
		} finally {
			if (origSR) Object.defineProperty(window, "SpeechRecognition", origSR);
			if (origWebkitSR) Object.defineProperty(window, "webkitSpeechRecognition", origWebkitSR);
		}
	});
});
