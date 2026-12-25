/**
 * Multi-format session export: HTML (via Core), Markdown, JSON, and PDF.
 * Every format saves exclusively to a user-confirmed path from the native
 * save dialog and returns `false` when cancelled.
 */

import type { AgentMessage, MessageContent } from "../../shared/rpc-types";
import { type SessionStore, useSessionStore } from "../stores/session";
import { sessionRuntimeStore } from "../stores/session-runtime-context";
import { useTabsStore } from "../stores/tabs";
import { toast } from "../stores/toast";
import { translate } from "./i18n";
import { isReasoningThinkingBlock } from "./messages";
import { focusedTabRpc, type TabRpc } from "./tab-rpc";
import { formatMessageMarkdown, formatTranscriptMarkdown } from "./transcript-copy";

export type SessionExportFormat = "html" | "markdown" | "json" | "pdf";

export interface SessionExportOptions {
	includeThinking?: boolean;
	includeTools?: boolean;
}

function focusedSessionState(): SessionStore {
	const tabId = useTabsStore.getState().activeTabId;
	return (
		(tabId ? sessionRuntimeStore<SessionStore>(tabId, "session")?.getState() : null) ?? useSessionStore.getState()
	);
}

function stemFor(sessionName: string | null | undefined): string {
	const slug = (sessionName ?? "session")
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9\u4e00-\u9fff_-]+/gi, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
	return slug || "session";
}

function filterMessageBlocks(messages: AgentMessage[], options: SessionExportOptions): AgentMessage[] {
	const includeThinking = options.includeThinking ?? true;
	const includeTools = options.includeTools ?? true;
	if (includeThinking && includeTools) return messages;
	const out: AgentMessage[] = [];
	for (const message of messages) {
		if (
			!includeTools &&
			(message.role === "toolResult" || message.role === "bashExecution" || message.role === "pythonExecution")
		) {
			continue;
		}
		if (typeof message.content === "string" || !Array.isArray(message.content)) {
			out.push(message);
			continue;
		}
		const filtered = (message.content as MessageContent[]).filter(block => {
			if (!includeThinking && isReasoningThinkingBlock(block)) return false;
			if (!includeTools && block.type === "toolCall") return false;
			return true;
		});
		if (filtered.length > 0) {
			out.push({ ...message, content: filtered });
		}
	}
	return out;
}

async function fetchTranscriptMessages(rpc: TabRpc, options: SessionExportOptions): Promise<AgentMessage[]> {
	const response = await rpc.getTranscript();
	if (!response.success) throw new Error(response.error);
	const raw = (response.data as { messages?: AgentMessage[] } | undefined)?.messages ?? [];
	return filterMessageBlocks(raw, options);
}

function escapeHtml(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function buildPrintableHtml(title: string, messages: AgentMessage[], options?: SessionExportOptions): string {
	const escapedTitle = escapeHtml(title);
	const effective = options ? filterMessageBlocks(messages, options) : messages;
	const sections: string[] = [];
	for (const message of effective) {
		const rendered = formatMessageMarkdown(message);
		if (!rendered) continue;
		sections.push(`<section class="turn"><pre class="body">${escapeHtml(rendered)}</pre></section>`);
	}
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${escapedTitle}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #1a1a1a; background: #fff; margin: 0; padding: 24px; line-height: 1.55; }
  h1 { font-size: 20px; margin: 0 0 16px; padding-bottom: 8px; border-bottom: 1px solid #e2e2e2; }
  .turn { margin-bottom: 16px; padding: 12px 14px; border: 1px solid #e6e6e6; border-radius: 8px; }
  .body { margin: 0; white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; line-height: 1.5; }
</style>
</head>
<body>
<h1>${escapedTitle}</h1>
${sections.join("\n")}
</body>
</html>`;
}

export async function exportSessionHtml(): Promise<boolean> {
	const rpc = focusedTabRpc();
	const stem = stemFor(focusedSessionState().sessionName);
	const outputPath = await window.omp.system.showSaveDialog(`${stem}.html`, [{ name: "HTML", extensions: ["html"] }]);
	if (!outputPath) return false;
	const response = await rpc.exportHtml(outputPath);
	if (!response.success) throw new Error(response.error);
	toast({ variant: "success", title: translate("export.sessionExported"), message: outputPath });
	return true;
}

export async function exportSessionMarkdown(options: SessionExportOptions = {}): Promise<boolean> {
	const rpc = focusedTabRpc();
	const stem = stemFor(focusedSessionState().sessionName);
	const messages = await fetchTranscriptMessages(rpc, options);
	if (messages.length === 0) {
		toast({ variant: "info", message: translate("dump.empty") });
		return false;
	}
	const markdown = formatTranscriptMarkdown(messages);
	const saved = await window.omp.system.saveTextFile({
		defaultPath: `${stem}.md`,
		filters: [{ name: "Markdown", extensions: ["md", "markdown"] }],
		content: markdown,
	});
	if (saved.error) throw new Error(saved.error);
	if (!saved.saved) return false;
	toast({ variant: "success", title: translate("export.sessionExported"), message: saved.path ?? "" });
	return true;
}

export async function exportSessionJson(options: SessionExportOptions = {}): Promise<boolean> {
	const rpc = focusedTabRpc();
	const session = focusedSessionState();
	const stem = stemFor(session.sessionName);
	const messages = await fetchTranscriptMessages(rpc, options);
	if (messages.length === 0) {
		toast({ variant: "info", message: translate("dump.empty") });
		return false;
	}
	const payload = {
		version: 1,
		exportedAt: new Date().toISOString(),
		sessionId: session.sessionId,
		sessionName: session.sessionName,
		cwd: session.cwd,
		messages,
	};
	const saved = await window.omp.system.saveTextFile({
		defaultPath: `${stem}.json`,
		filters: [{ name: "JSON", extensions: ["json"] }],
		content: `${JSON.stringify(payload, null, 2)}\n`,
	});
	if (saved.error) throw new Error(saved.error);
	if (!saved.saved) return false;
	toast({ variant: "success", title: translate("export.sessionExported"), message: saved.path ?? "" });
	return true;
}

export async function exportSessionPdf(options: SessionExportOptions = {}): Promise<boolean> {
	const rpc = focusedTabRpc();
	const session = focusedSessionState();
	const stem = stemFor(session.sessionName);
	const messages = await fetchTranscriptMessages(rpc, options);
	if (messages.length === 0) {
		toast({ variant: "info", message: translate("dump.empty") });
		return false;
	}
	const title = session.sessionName || "omp Session";
	const html = buildPrintableHtml(title, messages);
	const saved = await window.omp.system.exportPdf({
		defaultPath: `${stem}.pdf`,
		html,
	});
	if (saved.error) throw new Error(saved.error);
	if (!saved.saved) return false;
	toast({ variant: "success", title: translate("export.sessionExported"), message: saved.path ?? "" });
	return true;
}

export async function exportSession(format: SessionExportFormat, options: SessionExportOptions = {}): Promise<boolean> {
	switch (format) {
		case "html":
			return exportSessionHtml();
		case "markdown":
			return exportSessionMarkdown(options);
		case "json":
			return exportSessionJson(options);
		case "pdf":
			return exportSessionPdf(options);
	}
}
