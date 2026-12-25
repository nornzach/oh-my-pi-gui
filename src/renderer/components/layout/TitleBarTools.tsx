import { BarChart3, Mic, Radio, Share2, Users, Wrench } from "lucide-react";
import { useRef, useState } from "react";
import { useT } from "../../lib/i18n";
import { useUiStore } from "../../stores/ui";
import { ContextMenu, type ContextMenuAnchor, type ContextMenuItem } from "../common/ContextMenu";

export function TitleBarTools({ iconButton, sidebarVisible }: { iconButton: string; sidebarVisible: boolean }) {
	const t = useT();
	const [connectMenu, setConnectMenu] = useState<ContextMenuAnchor | null>(null);
	const connectButtonRef = useRef<HTMLButtonElement>(null);
	const openCollab = useUiStore(state => state.openCollab);
	const openLive = useUiStore(state => state.openLive);
	const openShareSession = useUiStore(state => state.openShareSession);
	const openStatsDashboard = useUiStore(state => state.openStatsDashboard);
	const openTools = useUiStore(state => state.openTools);

	const items: ContextMenuItem[] = [
		{
			id: "connect-collab",
			label: t("cmd.collab"),
			description: t("cmd.collab.desc"),
			icon: Radio,
			onSelect: () => {
				setConnectMenu(null);
				openCollab();
			},
		},
		{
			id: "connect-join",
			label: t("cmd.join"),
			description: t("cmd.join.desc"),
			icon: Users,
			onSelect: () => {
				setConnectMenu(null);
				openCollab("");
			},
		},
		{
			id: "connect-share",
			label: t("cmd.share"),
			description: t("cmd.share.desc"),
			icon: Share2,
			onSelect: () => {
				setConnectMenu(null);
				openShareSession();
			},
		},
		{
			id: "connect-live",
			label: t("cmd.live"),
			description: t("cmd.live.desc"),
			icon: Mic,
			onSelect: () => {
				setConnectMenu(null);
				openLive();
			},
		},
	];

	return (
		<>
			<button
				ref={connectButtonRef}
				type="button"
				aria-label={t("toolsHub.connect")}
				aria-expanded={connectMenu !== null}
				aria-haspopup="menu"
				title={t("toolsHub.connect")}
				onClick={event => {
					if (connectMenu) {
						setConnectMenu(null);
						return;
					}
					const rect = event.currentTarget.getBoundingClientRect();
					setConnectMenu({
						x: Number.isFinite(rect.left) ? rect.left : 8,
						y: (Number.isFinite(rect.bottom) ? rect.bottom : 40) + 4,
					});
				}}
				className={iconButton}
			>
				<Users aria-hidden="true" size={16} />
			</button>
			<button
				type="button"
				aria-label={t("cmd.stats")}
				title={t("cmd.stats")}
				onClick={openStatsDashboard}
				className={iconButton}
			>
				<BarChart3 aria-hidden="true" size={16} />
			</button>
			{!sidebarVisible && (
				<button
					type="button"
					aria-label={t("toolsHub.title")}
					title={t("toolsHub.title")}
					onClick={openTools}
					className={iconButton}
				>
					<Wrench aria-hidden="true" size={16} />
				</button>
			)}
			{connectMenu && (
				<ContextMenu
					x={connectMenu.x}
					y={connectMenu.y}
					trigger={connectButtonRef.current}
					onClose={() => setConnectMenu(null)}
					items={items}
				/>
			)}
		</>
	);
}
