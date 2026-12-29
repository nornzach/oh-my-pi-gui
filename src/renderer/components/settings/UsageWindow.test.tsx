import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { UsageCredits, UsageReport } from "../../../shared/rpc-types";
import { I18nProvider, translate } from "../../lib/i18n";
import { ProviderReportCard } from "./UsageWindow";

function renderCard(credits: UsageCredits | undefined): string {
	const report: UsageReport = {
		provider: "openai-codex",
		fetchedAt: 1_700_000_000_000,
		limits: [{ id: "5h", label: "5 Hour", usedFraction: 0.4, windowLabel: "5 Hour" }],
		...(credits ? { credits } : {}),
	};
	return renderToStaticMarkup(
		<I18nProvider>
			<ProviderReportCard
				now={1_700_000_000_000}
				providerName="OpenAI Codex"
				report={report}
				t={(key, params) => translate(key, params)}
			/>
		</I18nProvider>,
	);
}

describe("ProviderReportCard purchased credits display", () => {
	it("shows balance and paying status badge when paying from credits", () => {
		const html = renderCard({
			balance: "42.50",
			unit: "credits",
			hasCredits: true,
			funding: "credits",
		});
		expect(html).toContain("data-credits-row");
		expect(html).toContain("Credits");
		expect(html).toContain("42.50 credits");
		expect(html).toContain("Paying from credits");
		expect(html).toContain("text-(--omp-warning)");
	});

	it("shows Unlimited when credits are unlimited", () => {
		const html = renderCard({
			balance: null,
			unit: "credits",
			unlimited: true,
			funding: "credits",
		});
		expect(html).toContain("Unlimited");
		expect(html).toContain("Paying from credits");
	});

	it("shows error badges for spend cap, overage cap, and blocked credits", () => {
		const spendCapHtml = renderCard({
			balance: "15.00",
			unit: "credits",
			hasCredits: true,
			spendCapReached: true,
			funding: "blocked",
		});
		expect(spendCapHtml).toContain("Spend cap reached");
		expect(spendCapHtml).toContain("15.00 credits");
		expect(spendCapHtml).toContain("text-(--omp-error)");

		const overageCapHtml = renderCard({
			balance: "15.00",
			unit: "credits",
			hasCredits: true,
			overageLimitReached: true,
			funding: "blocked",
		});
		expect(overageCapHtml).toContain("Overage cap reached");
		expect(overageCapHtml).toContain("text-(--omp-error)");

		const blockedHtml = renderCard({
			balance: null,
			unit: "credits",
			funding: "blocked",
		});
		expect(blockedHtml).toContain("Credits");
		expect(blockedHtml).toContain("Credits blocked");
		expect(blockedHtml).toContain("text-(--omp-error)");
	});

	it("shows balance without warning badge when funding is included and credits are held", () => {
		const html = renderCard({
			balance: "10.00",
			unit: "credits",
			hasCredits: true,
			funding: "included",
		});
		expect(html).toContain("10.00 credits");
		expect(html).not.toContain("Paying from credits");
		expect(html).not.toContain("Credits blocked");
	});

	it("hides the credits row when an included-plan account holds no credits", () => {
		const html = renderCard({
			balance: "0",
			unit: "credits",
			hasCredits: false,
			unlimited: false,
			funding: "included",
		});
		expect(html).not.toContain("data-credits-row");
	});
});
