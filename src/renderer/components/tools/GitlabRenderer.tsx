import { useEffect, useState } from "react";
import { OutputText } from "../../lib/ansi";
import { extractImageDataUrl, languageFromPath, resultDetails, resultText, sanitizeToolText } from "../../lib/format";
import { translate, useT } from "../../lib/i18n";
import { MarkdownRenderer } from "../../lib/markdown";
import { PREVIEW_SCROLL_LG } from "../../lib/preview";
import { useTabRpc } from "../../lib/tab-rpc";
import { CodeBlock } from "../chat/CodeBlock";
import { Modal } from "../common";
import { ZoomableImage } from "../common/ImageViewer";
import type { ToolRendererProps } from "./ToolCard";

export function gitlabSummary(args: Record<string, unknown>, result?: unknown): string {
	if (typeof args.path === "string" && args.path.startsWith("mr://") && !args.op) {
		const target = /^mr:\/\/(?:(.+?)\/)?(\d+)(\/diff(?:\/(all|\d+))?)?(?:\?.*)?$/.exec(args.path);
		if (target)
			return `${translate(target[3] ? "gitlab.op.read_changes" : "gitlab.op.read_mr")} · ${target[1] ?? ""}!${target[2]}${target[4] && target[4] !== "all" ? ` · #${target[4]}` : ""}`;
		return sanitizeToolText(args.path);
	}
	const details = resultDetails(result);
	const repo = args.repo ?? details?.repo ?? args.group ?? "";
	const mr = Array.isArray(args.mr) ? args.mr.join(", ") : args.mr;
	const entity =
		typeof mr === "string" && /^!?\d+$/.test(mr)
			? `${repo}!${mr.replace(/^!/, "")}`
			: [repo, mr].filter(Boolean).join(" ");
	return sanitizeToolText(
		[
			args.op ? translate(`gitlab.op.${args.op}`) : "GitLab",
			entity,
			args.issue,
			args.path,
			args.pipeline ?? details?.pipelineId,
			args.job ?? details?.jobId,
			args.query,
		]
			.filter(value => typeof value === "number" || (typeof value === "string" && value.length))
			.join(" · "),
	);
}

function GitlabDiffPreview({ url }: { url: string }) {
	const rpc = useTabRpc();
	const t = useT();
	const [result, setResult] = useState<{ text: string } | { error: string }>();
	useEffect(() => {
		let active = true;
		setResult(undefined);
		void rpc
			.getGitlabDiffSlice(url)
			.then(response => {
				if (!active) return;
				if (!response.success) {
					setResult({ error: response.error });
					return;
				}
				const text = (response.data as { text?: unknown } | undefined)?.text;
				setResult(typeof text === "string" ? { text } : { error: t("common.unknownError") });
			})
			.catch(reason => {
				if (active) setResult({ error: String(reason) });
			});
		return () => {
			active = false;
		};
	}, [rpc, t, url]);
	if (!result) return <span role="status">{t("common.loading")}</span>;
	if ("error" in result) return <p role="alert">{result.error}</p>;
	return <CodeBlock code={result.text} language="diff" />;
}

export function GitlabRenderer({ args, result, partialResult, isPartial, isError }: ToolRendererProps) {
	const t = useT();
	const [expanded, setExpanded] = useState(false);
	const [slice, setSlice] = useState<{ label: string; url: string }>();
	const value = isPartial ? (partialResult ?? result) : result;
	const details = resultDetails(value);
	const display = details?.displayContent as { text?: string } | undefined;
	const raw = display?.text ?? resultText(value);
	const body = sanitizeToolText(raw);
	const file =
		typeof args.path === "string" && (args.op === "file_read" || args.path.startsWith("mr://"))
			? args.path
			: undefined;
	const image = extractImageDataUrl(value);
	if (image) return <ZoomableImage src={image} alt={file || t("tools.image.alt")} />;
	const title = file || gitlabSummary(args, value);
	const files =
		file?.startsWith("mr://") && /\/diff(?:\?|$)/.test(file) && !isError
			? Array.from(body.matchAll(/^\d+\. (.+)\n\s+(mr:\/\/[^\s]+\/diff\/[1-9]\d*(?:\?[^\s]+)?)\s*$/gm), match => ({
					label: match[1],
					url: match[2],
				}))
			: [];
	const preview =
		isError || args.op === "job_log" ? (
			<pre className="whitespace-pre-wrap break-words">
				<OutputText text={raw} />
			</pre>
		) : file && (!file.startsWith("mr://") || /\/diff\//.test(file)) ? (
			<CodeBlock code={body} language={file.startsWith("mr://") ? "diff" : languageFromPath(file)} />
		) : (
			<MarkdownRenderer content={body} />
		);
	return (
		<div className="space-y-1 text-omp-sm">
			{typeof details?.status === "string" && <span>{details.status}</span>}
			{files.length > 0 ? (
				<ul className={PREVIEW_SCROLL_LG}>
					{files.map(entry => (
						<li key={entry.url}>
							<button
								className="text-left font-mono text-(--omp-accent)"
								type="button"
								onClick={() => setSlice(entry)}
							>
								{entry.label}
							</button>
						</li>
					))}
				</ul>
			) : (
				body && (
					<>
						<button type="button" className="text-(--omp-accent)" onClick={() => setExpanded(true)}>
							{file || t("gitlab.preview")}
						</button>
						<div className={PREVIEW_SCROLL_LG}>{preview}</div>
					</>
				)
			)}
			{expanded && (
				<Modal open title={title} size="lg" onClose={() => setExpanded(false)}>
					{preview}
				</Modal>
			)}
			{slice && (
				<Modal open title={slice.label} size="lg" onClose={() => setSlice(undefined)}>
					<GitlabDiffPreview key={slice.url} url={slice.url} />
				</Modal>
			)}
		</div>
	);
}
