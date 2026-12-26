/**
 * Changelog window (/changelog): renders the GUI's own CHANGELOG.md through
 * the shared sanitized markdown pipeline. App.tsx lazy-loads this dialog module
 * only when `changelogOpen` becomes true so startup never parses the 240 KB raw
 * markdown payload.
 */

import changelogMarkdown from "../../../../CHANGELOG.md?raw";
import { useT } from "../../lib/i18n";
import { MarkdownRenderer } from "../../lib/markdown";
import { useUiStore } from "../../stores/ui";
import { Modal } from "../common";

export function ChangelogDialog() {
	const open = useUiStore(state => state.changelogOpen);
	if (!open) return null;
	return <ChangelogDialogBody />;
}

function ChangelogDialogBody() {
	const t = useT();
	const close = useUiStore(state => state.closeChangelog);

	return (
		<Modal dockable onClose={close} open size="lg" title={t("changelog.title")}>
			<MarkdownRenderer content={changelogMarkdown} />
		</Modal>
	);
}
