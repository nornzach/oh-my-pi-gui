import type { SessionStats } from "../../shared/rpc-types";
import { getFormattingLocale, translate } from "./i18n";

export function copilotBillingRows(premiumRequests: number, aiu?: SessionStats["aiu"]) {
	const rows: Array<{ label: string; value: string }> = [];
	if (aiu) {
		const amount = (aiu.nano / 1e9).toLocaleString(getFormattingLocale(), { maximumFractionDigits: 9 });
		rows.push({
			label: translate("usage.aiCredits"),
			value: aiu.unknownCalls ? translate("usage.aiCreditsPartial", { amount, count: aiu.unknownCalls }) : amount,
		});
	}
	if (premiumRequests > 0) rows.push({ label: translate("usage.premiumRequests"), value: String(premiumRequests) });
	return rows;
}
