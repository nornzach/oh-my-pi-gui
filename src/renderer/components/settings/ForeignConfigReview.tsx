import { useEffect, useRef, useState } from "react";
import { useT } from "../../lib/i18n";
import { useTabRpc } from "../../lib/tab-rpc";
import { toast } from "../../stores/toast";
import { Button } from "../common";

type Choice = "copy" | "symlink" | "skip";
interface MigrationResult {
	sources: { name: string; items: { name: string; kind: string }[]; notes: string[] }[];
	kept: number;
	skipped: string[];
}

export function ForeignConfigReview({ onReview }: { onReview?: () => void }) {
	const rpc = useTabRpc();
	const t = useT();
	const [sources, setSources] = useState<MigrationResult["sources"]>([]);
	const [choices, setChoices] = useState<Record<string, Choice>>({});
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const generationRef = useRef(0);
	useEffect(() => {
		const gen = ++generationRef.current;
		setSources([]);
		setChoices({});
		setBusy(false);
		setError("");
		if (!rpc.reviewForeignConfig) return;
		void rpc
			.reviewForeignConfig()
			.then(result => {
				if (generationRef.current !== gen) return;
				if (!result.success) {
					setError(result.error);
					return;
				}
				setSources((result.data as MigrationResult).sources);
			})
			.catch(reason => {
				if (generationRef.current === gen) setError(String(reason));
			});
		return () => {
			generationRef.current += 1;
		};
	}, [rpc]);
	if (error && !onReview) return <p role="alert">{error}</p>;
	if (!sources.length) return null;
	if (onReview)
		return (
			<Button variant="secondary" onClick={onReview}>
				{t("migration.title")}
			</Button>
		);
	async function apply() {
		if (busy) return;
		const gen = generationRef.current;
		setBusy(true);
		try {
			const response = await rpc.reviewForeignConfig(choices);
			if (generationRef.current !== gen) return;
			if (!response.success) throw new Error(response.error);
			const result = response.data as MigrationResult;
			setSources(result.sources);
			setChoices({});
			toast({
				variant: result.skipped.length ? "warning" : "success",
				message: [t("migration.done", { count: result.kept }), ...result.skipped].join("\n"),
			});
		} catch (reason) {
			if (generationRef.current === gen) toast({ variant: "error", message: String(reason) });
		} finally {
			if (generationRef.current === gen) setBusy(false);
		}
	}
	return (
		<section className="space-y-2 border-b border-(--omp-border) pb-3">
			<h3>{t("migration.title")}</h3>
			{sources.map(source => (
				<div key={source.name} className="flex items-start justify-between gap-3">
					<details>
						<summary>
							{source.name} · {source.items.length}
						</summary>
						<ul>
							{source.items.map(item => (
								<li key={`${item.kind}:${item.name}`}>{item.name}</li>
							))}
						</ul>
						{source.notes.map(note => (
							<p key={note}>{note}</p>
						))}
					</details>
					<select
						aria-label={source.name}
						value={choices[source.name] ?? ""}
						disabled={busy}
						onChange={event => setChoices({ ...choices, [source.name]: event.target.value as Choice })}
					>
						<option value="" disabled>
							—
						</option>
						{(["copy", "symlink", "skip"] as const).map(mode => (
							<option key={mode} value={mode}>
								{t(`migration.${mode}`)}
							</option>
						))}
					</select>
				</div>
			))}
			<p className="text-omp-sm text-(--omp-dim)">{t("migration.effects")}</p>
			<Button
				size="sm"
				disabled={busy || sources.some(source => !choices[source.name])}
				onClick={() => void apply()}
			>
				{t("common.apply")}
			</Button>
		</section>
	);
}
