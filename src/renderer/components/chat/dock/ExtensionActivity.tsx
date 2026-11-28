import { AnsiText } from "../../../lib/ansi";
import { useT } from "../../../lib/i18n";
import { PREVIEW_SCROLL_SM, PREVIEW_TEXT_CHARS } from "../../../lib/preview";
import { useExtensionUiStore } from "../../../stores/extension-ui";

export function useExtensionActivityVisible() {
	return useExtensionUiStore(
		state =>
			Object.keys(state.statusWidgets).length > 0 ||
			Object.keys(state.widgetPanels).length > 0 ||
			Boolean(state.panels?.header?.length || state.panels?.footer?.length),
	);
}

export function ExtensionActivity() {
	const t = useT();
	const status = useExtensionUiStore(state => state.statusWidgets);
	const widgets = useExtensionUiStore(state => state.widgetPanels);
	const placement = useExtensionUiStore(state => state.widgetPlacement);
	const panels = useExtensionUiStore(state => state.panels);
	if (
		!Object.keys(status).length &&
		!Object.keys(widgets).length &&
		!panels?.header?.length &&
		!panels?.footer?.length
	)
		return null;
	const renderPanel = (lines?: string[]) =>
		lines?.length ? (
			<pre className={`${PREVIEW_SCROLL_SM} whitespace-pre-wrap break-words`}>
				<AnsiText text={lines.join("\n").slice(0, PREVIEW_TEXT_CHARS)} />
			</pre>
		) : null;
	return (
		<section className="omp-rail-section">
			<h3>{t("cmd.extensions")}</h3>
			{renderPanel(panels?.header)}
			{Object.entries(status).map(([key, text]) => (
				<div key={key} aria-label={key} className="truncate text-omp-xs">
					<AnsiText text={text.slice(0, PREVIEW_TEXT_CHARS)} />
				</div>
			))}
			{Object.entries(widgets)
				.sort(
					([first], [second]) =>
						Number(placement[first] === "belowEditor") - Number(placement[second] === "belowEditor"),
				)
				.map(([key, lines]) => (
					<details key={key}>
						<summary className="cursor-pointer truncate text-omp-sm">{key}</summary>
						<pre className={PREVIEW_SCROLL_SM}>
							<AnsiText text={lines.join("\n").slice(0, PREVIEW_TEXT_CHARS)} />
						</pre>
					</details>
				))}
			{renderPanel(panels?.footer)}
		</section>
	);
}
