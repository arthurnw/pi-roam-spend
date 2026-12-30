import type {
	CostTotals,
	DailySpendPoint,
	ModelSpend,
	ProviderSpend,
	SpendWindowKey,
	WindowBreakdown,
	WorkspaceSpend,
} from "../contract.ts";
import {
	isWorkspaceArchived,
	resolveProviderName,
	resolveWorkspaceGroup,
	type ServerMetadata,
	type WorkspaceGroup,
} from "./server-metadata.ts";
import type { TurnUsage } from "./worker-parser.ts";

const DAY_MS = 86_400_000;
const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

export interface SessionTurns {
	readonly sessionId: string;
	readonly turns: readonly TurnUsage[];
}

interface MutableCostMetrics {
	totalCost: number;
	inputCost: number;
	outputCost: number;
	cacheReadCost: number;
	cacheWriteCost: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	turns: number;
}

function emptyCostMetrics(): MutableCostMetrics {
	return {
		totalCost: 0,
		inputCost: 0,
		outputCost: 0,
		cacheReadCost: 0,
		cacheWriteCost: 0,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		turns: 0,
	};
}

function addTurnMetrics(target: MutableCostMetrics, turn: TurnUsage): void {
	target.totalCost += turn.totalCost;
	target.inputCost += turn.inputCost;
	target.outputCost += turn.outputCost;
	target.cacheReadCost += turn.cacheReadCost;
	target.cacheWriteCost += turn.cacheWriteCost;
	target.inputTokens += turn.inputTokens;
	target.outputTokens += turn.outputTokens;
	target.cacheReadTokens += turn.cacheReadTokens;
	target.cacheWriteTokens += turn.cacheWriteTokens;
	target.turns += turn.turns;
}

/** Converts a UTC timestamp (ms) into a local YYYY-MM-DD key using JS timezoneOffsetMinutes (e.g. PST = +480). */
export function localDateKey(utcMs: number, tzOffsetMinutes: number): string {
	const d = new Date(utcMs - tzOffsetMinutes * 60_000);
	const y = d.getUTCFullYear();
	const m = String(d.getUTCMonth() + 1).padStart(2, "0");
	const day = String(d.getUTCDate()).padStart(2, "0");
	return `${y}-${m}-${day}`;
}

function formatDayLabel(dateKey: string): string {
	const parts = dateKey.split("-");
	const monthIdx = Number(parts[1]) - 1;
	const day = Number(parts[2]);
	const monthName = MONTH_SHORT[monthIdx] ?? parts[1];
	return `${monthName} ${day}`;
}

/** Returns UTC ms corresponding to 00:00:00.000 of the local day containing `utcMs`. */
export function startOfLocalDayUtcMs(utcMs: number, tzOffsetMinutes: number): number {
	const localMs = utcMs - tzOffsetMinutes * 60_000;
	const localDayStart = Math.floor(localMs / DAY_MS) * DAY_MS;
	return localDayStart + tzOffsetMinutes * 60_000;
}

function addDaysToDateKey(dateKey: string, deltaDays: number): string {
	const [y, m, d] = dateKey.split("-").map(Number);
	const dt = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + deltaDays));
	const yy = dt.getUTCFullYear();
	const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
	const dd = String(dt.getUTCDate()).padStart(2, "0");
	return `${yy}-${mm}-${dd}`;
}

interface DailyBucket {
	totalCost: number;
	turns: number;
	byProvider: Record<string, number>;
}

function toProviderSegments(byProvider: Record<string, number>) {
	return Object.entries(byProvider)
		.filter(([, cost]) => cost > 0)
		.sort((a, b) => b[1] - a[1])
		.map(([providerId, cost]) => ({ providerId, cost }));
}

function toDailyPoint(date: string, bucket: DailyBucket | undefined): DailySpendPoint {
	return {
		date,
		label: formatDayLabel(date),
		totalCost: bucket?.totalCost ?? 0,
		turns: bucket?.turns ?? 0,
		byProvider: bucket ? toProviderSegments(bucket.byProvider) : [],
	};
}

function buildContiguousDaily(
	startKey: string,
	dayCount: number,
	dailyMap: ReadonlyMap<string, DailyBucket>,
): DailySpendPoint[] {
	const points: DailySpendPoint[] = [];
	for (let i = 0; i < dayCount; i++) {
		const date = addDaysToDateKey(startKey, i);
		points.push(toDailyPoint(date, dailyMap.get(date)));
	}
	return points;
}

/**
 * Pure aggregation function: builds a WindowBreakdown for `windowKey` ("7d" | "30d" | "all")
 * from parsed worker turns and server metadata.
 */
export function aggregateWindow(
	sessions: readonly SessionTurns[],
	meta: ServerMetadata,
	windowKey: SpendWindowKey,
	nowMs: number,
	tzOffsetMinutes: number,
): WindowBreakdown {
	const todayStartUtc = startOfLocalDayUtcMs(nowMs, tzOffsetMinutes);
	const todayKey = localDateKey(nowMs, tzOffsetMinutes);
	const cutoffUtc =
		windowKey === "7d"
			? todayStartUtc - 6 * DAY_MS
			: windowKey === "30d"
				? todayStartUtc - 29 * DAY_MS
				: Number.NEGATIVE_INFINITY;

	const totals = { ...emptyCostMetrics(), sessions: 0 };
	const providerMap = new Map<string, MutableCostMetrics & { id: string; name: string }>();
	const modelMap = new Map<
		string,
		MutableCostMetrics & { id: string; providerId: string; providerName: string; model: string }
	>();
	const workspaceMap = new Map<
		string,
		{
			group: WorkspaceGroup;
			sessionIds: Set<string>;
			archivedSessionIds: Set<string>;
			archivedCost: number;
			providerCosts: Map<string, number>;
			turns: number;
			totalCost: number;
			inputCost: number;
			outputCost: number;
			cacheReadCost: number;
			cacheWriteCost: number;
		}
	>();
	const dailyMap = new Map<string, DailyBucket>();

	let earliestKey: string | null = null;

	for (const session of sessions) {
		let sessionHasUsage = false;
		const wsGroup = resolveWorkspaceGroup(session.sessionId, meta);
		const sessionArchived = isWorkspaceArchived(meta.workspaces.get(session.sessionId));

		for (const turn of session.turns) {
			if (turn.ts < cutoffUtc) continue;
			sessionHasUsage = true;

			addTurnMetrics(totals, turn);

			const providerId = turn.provider || "unknown";
			const providerName = resolveProviderName(providerId, meta.providerNames);

			let prov = providerMap.get(providerId);
			if (!prov) {
				prov = { id: providerId, name: providerName, ...emptyCostMetrics() };
				providerMap.set(providerId, prov);
			}
			addTurnMetrics(prov, turn);

			const modelKey = `${providerId}/${turn.model}`;
			let mod = modelMap.get(modelKey);
			if (!mod) {
				mod = { id: modelKey, providerId, providerName, model: turn.model, ...emptyCostMetrics() };
				modelMap.set(modelKey, mod);
			}
			addTurnMetrics(mod, turn);

			let wsAgg = workspaceMap.get(wsGroup.id);
			if (!wsAgg) {
				wsAgg = {
					group: wsGroup,
					sessionIds: new Set(),
					archivedSessionIds: new Set(),
					archivedCost: 0,
					providerCosts: new Map(),
					turns: 0,
					totalCost: 0,
					inputCost: 0,
					outputCost: 0,
					cacheReadCost: 0,
					cacheWriteCost: 0,
				};
				workspaceMap.set(wsGroup.id, wsAgg);
			}
			wsAgg.sessionIds.add(session.sessionId);
			if (sessionArchived) {
				wsAgg.archivedSessionIds.add(session.sessionId);
				wsAgg.archivedCost += turn.totalCost;
			}
			wsAgg.providerCosts.set(providerName, (wsAgg.providerCosts.get(providerName) ?? 0) + turn.totalCost);
			wsAgg.turns += turn.turns;
			wsAgg.totalCost += turn.totalCost;
			wsAgg.inputCost += turn.inputCost;
			wsAgg.outputCost += turn.outputCost;
			wsAgg.cacheReadCost += turn.cacheReadCost;
			wsAgg.cacheWriteCost += turn.cacheWriteCost;

			const dayKey = localDateKey(turn.ts, tzOffsetMinutes);
			if (earliestKey === null || dayKey < earliestKey) earliestKey = dayKey;
			let dayAgg = dailyMap.get(dayKey);
			if (!dayAgg) {
				dayAgg = { totalCost: 0, turns: 0, byProvider: {} };
				dailyMap.set(dayKey, dayAgg);
			}
			dayAgg.totalCost += turn.totalCost;
			dayAgg.turns += turn.turns;
			dayAgg.byProvider[providerId] = (dayAgg.byProvider[providerId] ?? 0) + turn.totalCost;
		}

		if (sessionHasUsage) totals.sessions += 1;
	}

	const denom = totals.totalCost > 0 ? totals.totalCost : 1;

	const byProvider: ProviderSpend[] = [...providerMap.values()]
		.sort((a, b) => b.totalCost - a.totalCost)
		.map((p) => ({ ...p, share: totals.totalCost > 0 ? p.totalCost / denom : 0 }));

	const byModel: ModelSpend[] = [...modelMap.values()]
		.sort((a, b) => b.totalCost - a.totalCost)
		.map((m) => ({ ...m, share: totals.totalCost > 0 ? m.totalCost / denom : 0 }));

	const byWorkspace: WorkspaceSpend[] = [...workspaceMap.values()]
		.sort((a, b) => b.totalCost - a.totalCost)
		.map((w) => {
			let topProvider: string | null = null;
			let topCost = -1;
			for (const [pName, cost] of w.providerCosts) {
				if (cost > topCost) {
					topCost = cost;
					topProvider = pName;
				}
			}
			return {
				id: w.group.id,
				name: w.group.name,
				kind: w.group.kind,
				parentName: w.group.parentName,
				goal: w.group.goal,
				sessionCount: w.sessionIds.size,
				archivedSessionCount: w.archivedSessionIds.size,
				archivedCost: w.archivedCost,
				archived: w.group.archived,
				turns: w.turns,
				totalCost: w.totalCost,
				inputCost: w.inputCost,
				outputCost: w.outputCost,
				cacheReadCost: w.cacheReadCost,
				cacheWriteCost: w.cacheWriteCost,
				share: totals.totalCost > 0 ? w.totalCost / denom : 0,
				topProvider,
			};
		});

	// Build chronological daily series.
	let daily: DailySpendPoint[] = [];
	if (windowKey === "7d" || windowKey === "30d") {
		const days = windowKey === "7d" ? 7 : 30;
		daily = buildContiguousDaily(addDaysToDateKey(todayKey, -(days - 1)), days, dailyMap);
	} else if (earliestKey !== null) {
		const endKey = todayKey > earliestKey ? todayKey : earliestKey;
		const startMs = Date.parse(`${earliestKey}T00:00:00Z`);
		const endMs = Date.parse(`${endKey}T00:00:00Z`);
		const spanDays = Math.round((endMs - startMs) / DAY_MS) + 1;
		if (spanDays <= 90) {
			daily = buildContiguousDaily(earliestKey, spanDays, dailyMap);
		} else {
			daily = [...dailyMap.keys()].sort().flatMap((date) => {
				const bucket = dailyMap.get(date);
				return bucket ? [toDailyPoint(date, bucket)] : [];
			});
		}
	}

	const finalTotals: CostTotals = { ...totals };
	return {
		window: windowKey,
		totals: finalTotals,
		byProvider,
		byModel,
		byWorkspace,
		daily,
	};
}
