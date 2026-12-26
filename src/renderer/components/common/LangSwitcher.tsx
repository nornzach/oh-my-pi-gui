/**
 * Language switcher: compact globe button with an explicit language menu.
 * Reads and persists the active language through useLang()
 * (localStorage LANG_KEY inside I18nProvider), so no extra wiring is needed —
 * the tooltip and the menu identify the current language.
 *
 * Mount point: the sidebar footer.
 */

import { Globe } from "lucide-react";
import { useRef, useState } from "react";
import { LANGUAGES, languageDetails } from "../../../shared/languages";
import { cx } from "../../lib/format";
import { useLang, useT } from "../../lib/i18n";
import { ContextMenu } from "./ContextMenu";

export interface LangSwitcherProps {
	className?: string;
	iconSize?: number;
	placement?: "below" | "above";
}

export function LangSwitcher({ className, iconSize = 15, placement = "below" }: LangSwitcherProps) {
	const { lang, setLang } = useLang();
	const t = useT();
	const buttonRef = useRef<HTMLButtonElement>(null);
	const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);
	return (
		<>
			<button
				ref={buttonRef}
				type="button"
				onClick={event => {
					const rect = event.currentTarget.getBoundingClientRect();
					const y = placement === "above" ? rect.top - 4 : rect.bottom + 4;
					setAnchor(anchor ? null : { x: rect.left, y });
				}}
				aria-haspopup="menu"
				aria-expanded={anchor !== null}
				title={`${t("lang.switch")} (${languageDetails(lang).name})`}
				aria-label={t("lang.switch")}
				className={cx("no-drag", className)}
			>
				<Globe aria-hidden="true" size={iconSize} strokeWidth={1.75} />
			</button>
			{anchor && (
				<ContextMenu
					trigger={buttonRef.current}
					x={anchor.x}
					y={anchor.y}
					placement={placement}
					onClose={() => setAnchor(null)}
					items={LANGUAGES.map(language => ({
						id: language.id,
						label: language.name,
						hint: language.id === lang ? "✓" : undefined,
						onSelect: () => {
							setLang(language.id);
							setAnchor(null);
						},
					}))}
				/>
			)}
		</>
	);
}
