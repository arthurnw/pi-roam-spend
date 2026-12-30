import {
	arr,
	bool,
	int,
	method,
	nullable,
	num,
	obj,
	oneOf,
	opt,
	Server,
	type Static,
	str,
} from "@earendil-works/pi-roam/v1";
import { spendPlugin } from "./plugin.ts";

export { messages } from "./messages.ts";

/** The Spend Pi Roam App. */
export const SpendApp = spendPlugin.app("app");

export const SpendWindowKeySchema = oneOf("7d", "30d", "all");
export type SpendWindowKey = Static<typeof SpendWindowKeySchema>;

export const WorkspaceGroupKindSchema = oneOf("coordinator", "project", "workspace", "session", "other");
export type WorkspaceGroupKind = Static<typeof WorkspaceGroupKindSchema>;

export const CostTotalsSchema = obj({
	totalCost: num(),
	inputCost: num(),
	outputCost: num(),
	cacheReadCost: num(),
	cacheWriteCost: num(),
	inputTokens: num(),
	outputTokens: num(),
	cacheReadTokens: num(),
	cacheWriteTokens: num(),
	turns: int(),
	sessions: int(),
});
export type CostTotals = Static<typeof CostTotalsSchema>;

export const ProviderSpendSchema = obj({
	id: str(),
	name: str(),
	totalCost: num(),
	inputCost: num(),
	outputCost: num(),
	cacheReadCost: num(),
	cacheWriteCost: num(),
	inputTokens: num(),
	outputTokens: num(),
	cacheReadTokens: num(),
	cacheWriteTokens: num(),
	turns: int(),
	share: num(),
});
export type ProviderSpend = Static<typeof ProviderSpendSchema>;

export const ModelSpendSchema = obj({
	id: str(),
	providerId: str(),
	providerName: str(),
	model: str(),
	totalCost: num(),
	inputCost: num(),
	outputCost: num(),
	cacheReadCost: num(),
	cacheWriteCost: num(),
	inputTokens: num(),
	outputTokens: num(),
	cacheReadTokens: num(),
	cacheWriteTokens: num(),
	turns: int(),
	share: num(),
});
export type ModelSpend = Static<typeof ModelSpendSchema>;

export const WorkspaceSpendSchema = obj({
	id: str(),
	name: str(),
	kind: WorkspaceGroupKindSchema,
	parentName: nullable(str()),
	goal: nullable(str()),
	sessionCount: int(),
	archivedSessionCount: int(),
	archivedCost: num(),
	archived: bool(),
	turns: int(),
	totalCost: num(),
	inputCost: num(),
	outputCost: num(),
	cacheReadCost: num(),
	cacheWriteCost: num(),
	share: num(),
	topProvider: nullable(str()),
});
export type WorkspaceSpend = Static<typeof WorkspaceSpendSchema>;

export const DailyProviderCostSchema = obj({
	providerId: str(),
	cost: num(),
});
export type DailyProviderCost = Static<typeof DailyProviderCostSchema>;

export const DailySpendPointSchema = obj({
	date: str(),
	label: str(),
	totalCost: num(),
	turns: int(),
	byProvider: arr(DailyProviderCostSchema),
});
export type DailySpendPoint = Static<typeof DailySpendPointSchema>;

export const WindowBreakdownSchema = obj({
	window: SpendWindowKeySchema,
	totals: CostTotalsSchema,
	byProvider: arr(ProviderSpendSchema),
	byModel: arr(ModelSpendSchema),
	byWorkspace: arr(WorkspaceSpendSchema),
	daily: arr(DailySpendPointSchema),
});
export type WindowBreakdown = Static<typeof WindowBreakdownSchema>;

export const SpendSnapshotSchema = obj({
	generatedAt: num(),
	workerCount: int(),
	cachedWorkerCount: int(),
	windows: obj({
		"7d": WindowBreakdownSchema,
		"30d": WindowBreakdownSchema,
		all: WindowBreakdownSchema,
	}),
});
export type SpendSnapshot = Static<typeof SpendSnapshotSchema>;

/** Server-side Spend aggregation remote. */
export const SpendService = spendPlugin.remote("service", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: {
		snapshot: method(
			obj({
				tzOffsetMinutes: opt(int()),
				forceRefresh: opt(bool()),
			}),
			SpendSnapshotSchema,
		),
	},
});
