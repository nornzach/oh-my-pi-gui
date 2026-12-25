import { ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { RequestDetail, RequestPage, RequestRow } from "../../../shared/stats-types";
import { useStats } from "../../hooks/use-stats";
import { formatMs, formatUsd } from "../../lib/chart";
import { getFormattingLocale, useT } from "../../lib/i18n";
import { Badge, Button, Modal, Spinner } from "../common";
import type { StatsRange } from "./StatsDashboard";
import { RouteFrame, SectionTitle, type StatColumn, StatTable, safeCompact, safeFinite } from "./shared";

const PAGE_SIZE = 25;

function formatRequestTime(timestamp: number, options?: Intl.DateTimeFormatOptions): string {
	return Number.isFinite(timestamp) ? new Date(timestamp).toLocaleString(getFormattingLocale(), options) : "—";
}

function DetailDrawer({ row, onClose }: { row: RequestRow; onClose: () => void }) {
	const t = useT();
	const [detail, setDetail] = useState<RequestDetail | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (row.id === undefined) {
			setDetail(null);
			setError(null);
			setLoading(false);
			return;
		}
		let cancelled = false;
		setDetail(null);
		setLoading(true);
		setError(null);
		window.omp.stats
			.fetch(`/api/request/${encodeURIComponent(String(row.id))}`)
			.then(result => {
				if (result && typeof result === "object" && "error" in result && result.error) {
					throw new Error(String(result.error));
				}
				if (!cancelled) setDetail(result as RequestDetail);
			})
			.catch((err: unknown) => {
				if (!cancelled) setError(err instanceof Error ? err.message : String(err));
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [row.id]);

	const hasPayload = detail !== null && (detail.messages !== undefined || detail.output !== undefined);
	const payloadText = hasPayload
		? JSON.stringify({ messages: detail.messages, output: detail.output }, null, 2).slice(0, 40_000)
		: t("stats.requests.emptyPayload");

	return (
		<Modal
			open
			onClose={onClose}
			size="lg"
			title={`${row.model} · ${formatRequestTime(row.timestamp)}`}
			bodyClassName="p-0"
			panelClassName="ml-auto mr-0"
		>
			<div className="min-h-0 flex-1 overflow-y-auto p-4">
				<div className="mb-3 grid grid-cols-2 gap-2 text-omp-sm">
					{[
						[t("stats.col.provider"), row.provider],
						[t("stats.requests.detail.api"), row.api],
						[t("stats.requests.detail.stopReason"), row.stopReason],
						[t("stats.col.duration"), formatMs(row.duration)],
						[t("stats.col.ttft"), formatMs(row.ttft)],
						[t("stats.col.cost"), formatUsd(row.usage?.cost?.total ?? 0)],
						[t("stats.requests.detail.input"), safeCompact(row.usage?.input ?? 0)],
						[t("stats.requests.detail.output"), safeCompact(row.usage?.output ?? 0)],
						[t("stats.requests.detail.cacheRead"), safeCompact(row.usage?.cacheRead ?? 0)],
						[t("stats.requests.detail.cacheWrite"), safeCompact(row.usage?.cacheWrite ?? 0)],
					].map(([label, value]) => (
						<div className="rounded-md border border-(--omp-border-muted) px-2.5 py-1.5" key={label}>
							<div className="text-omp-xxs font-semibold text-(--omp-dim)">{label}</div>
							<div className="mt-0.5 truncate font-mono text-(--omp-text)">{value}</div>
						</div>
					))}
				</div>
				{row.errorMessage && (
					<div className="mb-3 rounded-md border border-[color-mix(in_srgb,var(--omp-error)_40%,transparent)] bg-transparent px-3 py-2 font-mono text-omp-xs break-words text-(--omp-error)">
						{row.errorMessage}
					</div>
				)}
				<SectionTitle>{t("stats.requests.payload")}</SectionTitle>
				{loading ? (
					<div className="flex items-center gap-2 py-4">
						<Spinner size="sm" />
						<span className="text-omp-sm text-(--omp-dim)">{t("stats.requests.loadingDetail")}</span>
					</div>
				) : error ? (
					<div className="text-omp-sm text-(--omp-error)">{error}</div>
				) : (
					<pre className="max-h-[45vh] overflow-auto rounded-md border border-(--omp-border-muted) bg-(--omp-code-bg) p-3 font-mono text-omp-xs leading-[1.5] break-words whitespace-pre-wrap text-(--omp-muted)">
						{payloadText}
					</pre>
				)}
			</div>
		</Modal>
	);
}

export function RequestsRoute({ range, refreshKey }: { range: StatsRange; refreshKey: number }) {
	const t = useT();
	const [cursors, setCursors] = useState<(string | null)[]>([null]);
	const [selected, setSelected] = useState<RequestRow | null>(null);
	// Reset cursor pagination and open drawer whenever the time range changes.
	// biome-ignore lint/correctness/useExhaustiveDependencies: intentionally reset pagination when range changes
	useEffect(() => {
		setCursors([null]);
		setSelected(null);
	}, [range]);
	const page = cursors.length - 1;
	const cursor = cursors[page];
	const params = useMemo(() => ({ range, limit: String(PAGE_SIZE), ...(cursor ? { cursor } : {}) }), [range, cursor]);
	const { data, isLoading, error, refetch } = useStats<RequestPage>("/api/stats/requests", params);
	useEffect(() => {
		if (refreshKey > 0) refetch();
	}, [refreshKey, refetch]);
	const rows = data?.rows ?? [];
	const total = safeFinite(data?.total);
	const pages = Math.max(page + 1, Math.ceil(total / PAGE_SIZE));

	const columns: StatColumn<RequestRow>[] = useMemo(
		() => [
			{
				key: "time",
				label: t("stats.col.when"),
				render: row => (
					<span className="whitespace-nowrap text-(--omp-muted)">
						{formatRequestTime(row.timestamp, {
							month: "short",
							day: "numeric",
							hour: "2-digit",
							minute: "2-digit",
							second: "2-digit",
						})}
					</span>
				),
			},
			{
				key: "model",
				label: t("stats.col.model"),
				render: row => (
					<span>
						<span className="block font-mono text-(--omp-text)">{row.model}</span>
						<span className="block text-omp-xs text-(--omp-dim)">{row.provider}</span>
					</span>
				),
			},
			{
				key: "status",
				label: t("stats.col.status"),
				render: row =>
					row.errorMessage ? (
						<Badge variant="error">{row.stopReason || "error"}</Badge>
					) : (
						<Badge variant="success">{row.stopReason || "ok"}</Badge>
					),
			},
			{ key: "duration", label: t("stats.col.duration"), align: "right", render: row => formatMs(row.duration) },
			{ key: "ttft", label: t("stats.col.ttft"), align: "right", render: row => formatMs(row.ttft) },
			{
				key: "tokens",
				label: t("stats.col.tokens"),
				align: "right",
				render: row => safeCompact(row.usage?.totalTokens ?? 0),
			},
			{
				key: "cost",
				label: t("stats.col.cost"),
				align: "right",
				render: row => formatUsd(row.usage?.cost?.total ?? 0),
			},
			{
				key: "folder",
				label: t("stats.col.project"),
				render: row => <span className="text-omp-xs text-(--omp-dim)">{row.folder}</span>,
			},
		],
		[t],
	);

	return (
		<RouteFrame
			hasData={data !== null}
			empty={page === 0 && rows.length === 0}
			error={error}
			loading={isLoading}
			onRetry={refetch}
		>
			<SectionTitle>{t("stats.requests.sectionTitle", { count: total })}</SectionTitle>
			<StatTable
				columns={columns}
				keyFor={row => `${row.id ?? row.entryId}-${row.timestamp}`}
				onRowClick={setSelected}
				rows={rows}
			/>
			<div className="mt-2 flex items-center justify-between">
				<span className="text-omp-xs text-(--omp-dim)">{t("stats.requests.rowHint")}</span>
				<div className="flex items-center gap-1.5">
					<Button
						disabled={page === 0 || isLoading}
						icon={<ChevronLeft size={11} />}
						onClick={() => {
							setSelected(null);
							setCursors(previous => (previous.length > 1 ? previous.slice(0, -1) : previous));
						}}
						size="sm"
						variant="ghost"
					>
						{t("stats.requests.prev")}
					</Button>
					<span className="text-omp-xs tabular-nums text-(--omp-muted)">
						{page + 1} / {pages}
					</span>
					<Button
						disabled={!data?.nextCursor || isLoading}
						onClick={() => {
							if (data?.nextCursor) {
								setSelected(null);
								setCursors(previous => [...previous, data.nextCursor]);
							}
						}}
						size="sm"
						trailingIcon={<ChevronRight size={11} />}
						variant="ghost"
					>
						{t("stats.requests.next")}
					</Button>
				</div>
			</div>
			{selected && <DetailDrawer onClose={() => setSelected(null)} row={selected} />}
		</RouteFrame>
	);
}
