/**
 * Learned-skill review: a skill is new until reviewed, reads "updated" only when
 * omp rewrote it after the review, and the review diff shows the change itself.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RpcSkillDetail, RpcSkillInfo } from "../../shared/rpc-types";
import {
	learnedSkillsOf,
	pendingReviewCount,
	type ReviewedSkill,
	skillReviewDiff,
	skillReviewState,
	useSkillReviewStore,
} from "./skill-review";

function skill(name: string, modifiedAt: number, managed = true): RpcSkillInfo {
	return {
		name,
		description: "Deploy the app",
		source: "omp:user",
		enabled: true,
		location: `/skills/${name}`,
		provider: "omp",
		providerName: "omp",
		level: "user",
		managed,
		hidden: false,
		modifiedAt,
	};
}

const reviewedAt100: ReviewedSkill = {
	modifiedAt: 100,
	description: "Deploy the app",
	body: "1. build\n2. push\n",
	reviewedAt: 150,
};

describe("skill review", () => {
	it("counts unreviewed and rewritten learned skills, never authored ones", () => {
		const skills = [skill("deploy", 100), skill("release", 200), skill("fresh", 300), skill("mine", 400, false)];
		const reviewed = { deploy: reviewedAt100, release: { ...reviewedAt100, modifiedAt: 100 } };
		const learned = learnedSkillsOf(skills);

		expect(
			learned.map(item => [item.name, skillReviewState(item, reviewed[item.name as keyof typeof reviewed])]),
		).toEqual([
			["deploy", "reviewed"],
			["release", "changed"],
			["fresh", "new"],
		]);
		expect(pendingReviewCount(learned, reviewed)).toBe(2);
	});

	it("diffs the rewrite against what was reviewed, and finds nothing when only the timestamp moved", () => {
		const rewritten: RpcSkillDetail = { ...skill("deploy", 300), body: "1. build\n2. test\n3. push\n" };
		const diff = skillReviewDiff(reviewedAt100, rewritten);
		// Hunks only — DiffView renders any file header as content.
		expect(diff?.startsWith("@@")).toBe(true);
		expect(diff).toContain("+2. test");
		expect(diff).not.toContain("-1. build");

		const touched: RpcSkillDetail = { ...skill("deploy", 300), body: "1. build\n2. push" };
		expect(skillReviewDiff(reviewedAt100, touched)).toBeNull();
	});
});

describe("useSkillReviewStore", () => {
	afterEach(() => {
		useSkillReviewStore.setState({ hydrated: false, reviewed: {}, learned: null });
		delete (globalThis as Record<string, unknown>).window;
		vi.restoreAllMocks();
	});

	it("deduplicates concurrent hydrate calls and preserves markReviewed/forget made during hydration", async () => {
		const gate = Promise.withResolvers<unknown>();
		const getPref = vi.fn(() => gate.promise);
		const setPref = vi.fn(async () => {});
		(globalThis as Record<string, unknown>).window = { omp: { prefs: { get: getPref, set: setPref } } };

		const h1 = useSkillReviewStore.getState().hydrate();
		const h2 = useSkillReviewStore.getState().hydrate();
		expect(getPref).toHaveBeenCalledTimes(1);

		const freshDetail: RpcSkillDetail = { ...skill("fresh", 500), body: "do work" };
		await useSkillReviewStore.getState().markReviewed(freshDetail);
		await useSkillReviewStore.getState().forget("removed");

		gate.resolve({
			existing: reviewedAt100,
			removed: reviewedAt100,
			corrupt: { modifiedAt: Number.NaN, body: "bad" },
		});
		await Promise.all([h1, h2]);

		const state = useSkillReviewStore.getState();
		expect(state.hydrated).toBe(true);
		expect(state.reviewed.existing).toEqual(reviewedAt100);
		expect(state.reviewed.fresh?.body).toBe("do work");
		expect(state.reviewed.removed).toBeUndefined();
		expect(state.reviewed.corrupt).toBeUndefined();
	});

	it("updates the snapshot when only the description changed", async () => {
		const setPref = vi.fn(async () => {});
		(globalThis as Record<string, unknown>).window = {
			omp: { prefs: { get: vi.fn(async () => ({})), set: setPref } },
		};
		useSkillReviewStore.setState({ hydrated: true, reviewed: { deploy: reviewedAt100 } });

		const updated: RpcSkillDetail = {
			...skill("deploy", 100),
			description: "Deploy the app safely",
			body: reviewedAt100.body,
		};
		await useSkillReviewStore.getState().markReviewed(updated);

		expect(useSkillReviewStore.getState().reviewed.deploy?.description).toBe("Deploy the app safely");
		expect(setPref).toHaveBeenCalledTimes(1);
	});
});
