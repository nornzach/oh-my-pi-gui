/**
 * Shared `omp_plugins` host-tool handler body for the local-bot and bot-host
 * runtimes: list/search card + JSON result shape, `propose_mcp` duplicate
 * detection, and mutating actions with reauth tracking. Card DATA building
 * stays in omp-bridge; card emission and post-mutation bookkeeping are
 * per-runtime adapters.
 */
import type { BotConnectorActionInput, BotConnectorActionResult, BotConnectorItem } from "../bot-protocol";
import {
	buildConnectorSearchCardData,
	buildProposedMcpItem,
	isMutatingConnectorAction,
	normalizePluginToolActionInput,
	type OmpEcosystemBridge,
} from "./omp-bridge";

export type ConnectorCardPayload = {
	query: string;
	items: BotConnectorItem[];
	unavailableReason?: string;
};

export interface OmpPluginsToolAdapters {
	emitCard(data: ConnectorCardPayload, title?: string): void;
	withReauthTracking<TResult extends { ok: boolean }>(
		connectorId: string,
		fn: () => Promise<TResult>,
	): Promise<TResult>;
	afterMutation(input: BotConnectorActionInput, result: BotConnectorActionResult): void;
}

export async function runOmpPluginsToolAction(
	bridge: OmpEcosystemBridge,
	args: Record<string, unknown>,
	adapters: OmpPluginsToolAdapters,
): Promise<string> {
	const action = typeof args.action === "string" ? args.action.trim() : "list";
	const shouldRenderCard = args.render_card !== false;

	if (action === "list" || action === "search") {
		const query = typeof args.query === "string" ? args.query.trim() : "";
		const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : 12;
		const snap = await bridge.searchConnectors(query, {
			limit,
			allowSeed: args.allow_seed === true,
		});
		const card = buildConnectorSearchCardData(snap, {
			cardTitle: typeof args.card_title === "string" ? args.card_title : undefined,
			maxItems: 8,
		});
		if (shouldRenderCard && (card.data.items.length > 0 || Boolean(card.data.unavailableReason))) {
			adapters.emitCard(card.data, card.title);
		}
		return JSON.stringify({
			query: snap.query,
			connectedCount: snap.connectedCount,
			installedPluginCount: snap.installedPluginCount,
			marketplaceCount: snap.marketplaceCount,
			...(snap.unavailableReason ? { unavailableReason: snap.unavailableReason } : {}),
			cardDisplayed: shouldRenderCard && (card.data.items.length > 0 || Boolean(card.data.unavailableReason)),
			items: snap.items,
		});
	}

	if (action === "propose_mcp") {
		const rawName =
			typeof args.id === "string" && args.id.trim()
				? args.id.trim()
				: typeof args.name === "string" && args.name.trim()
					? args.name.trim()
					: "";
		const existing = rawName ? await bridge.refreshMcpItem(rawName).catch(() => undefined) : undefined;
		const proposed = buildProposedMcpItem(args, existing ? [existing] : undefined);
		if (shouldRenderCard) {
			adapters.emitCard({ query: "", items: [proposed.item] }, proposed.cardTitle);
		}
		return JSON.stringify({
			ok: true,
			cardDisplayed: shouldRenderCard,
			duplicate: proposed.duplicate,
			item: proposed.item,
			message: proposed.duplicate
				? `MCP connector "${proposed.item.name}" is already configured. Rendered its live card so the user can manage it.`
				: `Rendered an interactive bind card for MCP connector "${proposed.item.name}" so the user can connect it with one click.`,
		});
	}

	if (!isMutatingConnectorAction(action)) {
		throw new Error(`Unsupported omp_plugins action "${action}".`);
	}
	const actionInput = normalizePluginToolActionInput(args);
	if (!actionInput) {
		throw new Error(`id is required for omp_plugins action="${action}".`);
	}
	const reauthConnector = actionInput.action === "reauth" ? actionInput.id.trim() : "";
	const result = await adapters.withReauthTracking(reauthConnector, () => bridge.runConnectorAction(actionInput));
	adapters.afterMutation(actionInput, result);
	if (shouldRenderCard && result.item) {
		adapters.emitCard({ query: "", items: [result.item] });
	}
	return JSON.stringify(result);
}
