import { openPathExternally } from "./file-actions";
import { copyText } from "./format";
import { translate } from "./i18n";
import { focusedTabRpc, type TabRpc } from "./tab-rpc";

export async function accessLocalDirectory(action: "open" | "copy", rpc: TabRpc = focusedTabRpc()): Promise<void> {
	const response = await rpc.command({ type: "ensure_local_directory" });
	if (!response.success) throw new Error(response.error);
	const directory = (response.data as { directory: string }).directory;
	if (action === "open") await openPathExternally(directory);
	else if (!(await copyText(directory))) throw new Error(translate("copySelector.failed"));
}
