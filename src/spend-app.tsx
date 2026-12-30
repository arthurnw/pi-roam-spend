import { RefreshIcon, useAction, useHost, useMessages } from "@earendil-works/pi-roam/v1/web";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	type DailySpendPoint,
	type ModelSpend,
	type ProviderSpend,
	SpendService,
	type SpendSnapshot,
	type SpendWindowKey,
	type WorkspaceGroupKind,
	type WorkspaceSpend,
} from "../contract.ts";
import { messages } from "../messages.ts";
import "./spend.css";

const PROVIDER_COLORS: Readonly<Record<string, string>> = {
	anthropic: "#d97757",
	google: "#4285f4",
	openai: "#10a37f",
	"openai-codex": "#0ea5e9",
	openrouter: "#8b5cf6",
	xai: "#f59e0b",
	groq: "#ec4899",
	mistral: "#f97316",
	deepseek: "#6366f1",
};

const FALLBACK_PALETTE = ["#3b82f6", "#14b8a6", "#f59e0b", "#ec4899", "#8b5cf6", "#06b6d4"] as const;

function colorForProvider(providerId: string): string {
	const key = providerId.toLowerCase();
	const fixed = PROVIDER_COLORS[key];
	if (fixed) return fixed;
	let hash = 0;
	for (let i = 0; i < key.length; i++) {
		hash = (hash * 31 + key.charCodeAt(i)) | 0;
	}
	return FALLBACK_PALETTE[Math.abs(hash) % FALLBACK_PALETTE.length] ?? "#3b82f6";
}

function formatUsd(amount: number): string {
	if (!Number.isFinite(amount) || amount <= 0) return "$0.00";
	if (amount < 0.01) return `$${amount.toFixed(4)}`;
	if (amount >= 1000) {
		return `$${amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
	}
	return `$${amount.toFixed(2)}`;
}

function formatCompactTokens(tokens: number): string {
	if (!Number.isFinite(tokens) || tokens <= 0) return "0";
	if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`;
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
	if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
	return String(Math.round(tokens));
}

function formatPercent(share: number): string {
	const pct = share * 100;
	if (pct > 0 && pct < 0.1) return "<0.1%";
	if (pct >= 10) return `${Math.round(pct)}%`;
	return `${pct.toFixed(1)}%`;
}

function badgeKeyForKind(kind: WorkspaceGroupKind) {
	switch (kind) {
		case "coordinator":
			return "coordinatorBadge" as const;
		case "project":
			return "projectBadge" as const;
		case "workspace":
			return "workspaceBadge" as const;
		case "session":
			return "sessionBadge" as const;
		case "other":
			return "otherBadge" as const;
	}
}

const WINDOW_OPTIONS = [
	{ key: "7d", shortKey: "short7d", fullKey: "window7d" },
	{ key: "30d", shortKey: "short30d", fullKey: "window30d" },
	{ key: "all", shortKey: "shortAll", fullKey: "windowAll" },
] as const;

type SpendLoadState =
	| { readonly status: "loading" }
	| { readonly status: "error"; readonly message: string }
	| { readonly status: "ready"; readonly snapshot: SpendSnapshot; readonly refreshing: boolean };

export function SpendAppView() {
	const host = useHost();
	const { t } = useMessages(messages);
	const fetchAction = useAction();
	const mountedRef = useRef(true);

	const [windowKey, setWindowKey] = useState<SpendWindowKey>("7d");
	const [loadState, setLoadState] = useState<SpendLoadState>({ status: "loading" });

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const loadSnapshot = useCallback(
		async (forceRefresh: boolean) => {
			setLoadState((prev) => (prev.status === "ready" ? { ...prev, refreshing: true } : { status: "loading" }));
			try {
				const tzOffsetMinutes = new Date().getTimezoneOffset();
				const result = await fetchAction.run((ctx) =>
					host.root(async (root) => {
						const service = await root.get(SpendService, {});
						return await service.snapshot({ tzOffsetMinutes, forceRefresh }, root);
					}, ctx),
				);
				if (!mountedRef.current || result === undefined) return;
				if (result.kind === "done") {
					setLoadState({ status: "ready", snapshot: result.value, refreshing: false });
				} else if (result.kind === "failed") {
					const message = typeof result.error === "string" ? result.error : t("loadFailed");
					setLoadState((prev) =>
						prev.status === "ready" ? { ...prev, refreshing: false } : { status: "error", message },
					);
				} else {
					setLoadState((prev) => (prev.status === "ready" ? { ...prev, refreshing: false } : prev));
				}
			} catch (err) {
				if (!mountedRef.current) return;
				const message = err instanceof Error ? err.message : t("loadFailed");
				setLoadState((prev) =>
					prev.status === "ready" ? { ...prev, refreshing: false } : { status: "error", message },
				);
			}
		},
		[fetchAction, host, t],
	);

	useEffect(() => {
		void loadSnapshot(false);
	}, [loadSnapshot]);

	const snapshot = loadState.status === "ready" ? loadState.snapshot : null;
	const refreshing = loadState.status === "ready" && loadState.refreshing;
	const loading = loadState.status === "loading";
	const active = snapshot?.windows[windowKey] ?? null;

	return (
		<div className="anw-spend">
			<div className="anw-spend__inner">
				<header className="anw-spend__header">
					<div className="anw-spend__title-group">
						<h1 className="anw-spend__title">{t("app")}</h1>
						<p className="anw-spend__meta">
							{snapshot
								? `${snapshot.workerCount} ${snapshot.workerCount === 1 ? t("session") : t("sessions")} scanned · ${new Date(snapshot.generatedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`
								: t("subtitle")}
						</p>
					</div>

					<div className="anw-spend__controls">
						<div className="anw-spend__segmented" role="tablist" aria-label="Timeframe">
							{WINDOW_OPTIONS.map(({ key, shortKey }) => (
								<button
									key={key}
									type="button"
									role="tab"
									aria-selected={windowKey === key}
									data-active={windowKey === key}
									className="anw-spend__seg-btn"
									onClick={() => setWindowKey(key)}
								>
									{t(shortKey)}
								</button>
							))}
						</div>

						<button
							type="button"
							className="anw-spend__refresh"
							data-spinning={refreshing}
							disabled={loading || refreshing}
							onClick={() => void loadSnapshot(true)}
						>
							<RefreshIcon />
							<span>{t("refresh")}</span>
						</button>
					</div>
				</header>

				{loadState.status === "error" ? (
					<section className="anw-spend__state">
						<p className="anw-spend__state-title">{t("loadFailed")}</p>
						<p className="anw-spend__state-body">{loadState.message}</p>
						<button type="button" className="anw-spend__refresh" onClick={() => void loadSnapshot(true)}>
							{t("retry")}
						</button>
					</section>
				) : loadState.status === "loading" ? (
					<section className="anw-spend__state">
						<p className="anw-spend__state-body">{t("loading")}</p>
					</section>
				) : snapshot && active ? (
					<>
						<section className="anw-spend__kpis" aria-label="Spend summary">
							{WINDOW_OPTIONS.map(({ key, fullKey }) => {
								const w = snapshot.windows[key];
								const isCurrent = key === windowKey;
								return (
									<button
										key={key}
										type="button"
										className="anw-spend__kpi"
										data-active={isCurrent}
										onClick={() => setWindowKey(key)}
									>
										<span className="anw-spend__kpi-label">{t(fullKey)}</span>
										<span className="anw-spend__kpi-value">{formatUsd(w.totals.totalCost)}</span>
										<span className="anw-spend__kpi-sub">
											{w.totals.turns.toLocaleString()} {w.totals.turns === 1 ? t("turn") : t("turns")} ·{" "}
											{w.totals.sessions} {w.totals.sessions === 1 ? t("session") : t("sessions")}
										</span>
									</button>
								);
							})}
						</section>

						{active.totals.totalCost <= 0 && active.totals.turns === 0 ? (
							<section className="anw-spend__state">
								<p className="anw-spend__state-title">{t("noUsageTitle")}</p>
								<p className="anw-spend__state-body">{t("noUsageBody")}</p>
							</section>
						) : (
							<>
								<DailySpendChart byProvider={active.byProvider} daily={active.daily} windowKey={windowKey} />

								<div className="anw-spend__grid">
									<ProviderCard providers={active.byProvider} />
									<ModelCard models={active.byModel} />
								</div>

								<WorkspaceCard workspaces={active.byWorkspace} />
							</>
						)}
					</>
				) : null}
			</div>
		</div>
	);
}

const DailySpendChart = memo(function DailySpendChart({
	byProvider,
	daily,
	windowKey,
}: {
	readonly byProvider: readonly ProviderSpend[];
	readonly daily: readonly DailySpendPoint[];
	readonly windowKey: SpendWindowKey;
}) {
	const { t } = useMessages(messages);
	const [hoveredDay, setHoveredDay] = useState<DailySpendPoint | null>(null);

	// Reset hovered day when switching timeframe windows.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset hover when timeframe changes
	useEffect(() => {
		setHoveredDay(null);
	}, [windowKey]);

	const providerNameById = useMemo(() => {
		const map = new Map<string, string>();
		for (const p of byProvider) {
			map.set(p.id, p.name);
		}
		return map;
	}, [byProvider]);

	const maxDailyCost = useMemo(() => {
		let max = 0;
		for (const d of daily) {
			if (d.totalCost > max) max = d.totalCost;
		}
		return max;
	}, [daily]);

	return (
		<section className="anw-spend__card" aria-label={t("dailySpend")}>
			<div className="anw-spend__card-head">
				<h2 className="anw-spend__card-title">{t("dailySpend")}</h2>
				<div className="anw-spend__legend">
					{byProvider.map((prov) => (
						<span key={prov.id} className="anw-spend__legend-item">
							<span className="anw-spend__dot" style={{ background: colorForProvider(prov.id) }} />
							<span>{prov.name}</span>
						</span>
					))}
				</div>
			</div>

			<div className="anw-spend__chart-wrap">
				<div className="anw-spend__chart-area">
					{daily.map((day) => {
						const pct = maxDailyCost > 0 ? (day.totalCost / maxDailyCost) * 100 : 0;
						const summaryLabel = `${day.label}: ${formatUsd(day.totalCost)} (${day.turns} ${day.turns === 1 ? t("turn") : t("turns")})`;
						return (
							<button
								key={day.date}
								type="button"
								className="anw-spend__bar-col"
								title={summaryLabel}
								aria-label={summaryLabel}
								onMouseEnter={() => setHoveredDay(day)}
								onMouseLeave={() => setHoveredDay(null)}
								onFocus={() => setHoveredDay(day)}
								onBlur={() => setHoveredDay(null)}
							>
								{day.totalCost > 0 ? (
									<div className="anw-spend__bar-stack" style={{ height: `${Math.max(pct, 3)}%` }}>
										{day.byProvider.map(({ providerId, cost }) => (
											<div
												key={providerId}
												className="anw-spend__bar-seg"
												style={{
													height: `${(cost / day.totalCost) * 100}%`,
													background: colorForProvider(providerId),
												}}
											/>
										))}
									</div>
								) : (
									<div className="anw-spend__bar-zero" />
								)}
							</button>
						);
					})}
				</div>

				<div className="anw-spend__chart-axis">
					<span>{daily[0]?.label ?? ""}</span>
					{hoveredDay ? (
						<span className="anw-spend__chart-hover">
							<strong>{hoveredDay.label}</strong> · {formatUsd(hoveredDay.totalCost)} ·{" "}
							{hoveredDay.turns.toLocaleString()} {hoveredDay.turns === 1 ? t("turn") : t("turns")}
							{hoveredDay.byProvider.length > 1
								? ` (${hoveredDay.byProvider
										.map(
											({ providerId, cost }) =>
												`${providerNameById.get(providerId) ?? providerId} ${formatUsd(cost)}`,
										)
										.join(" · ")})`
								: ""}
						</span>
					) : (
						<span>{maxDailyCost > 0 ? `Peak ${formatUsd(maxDailyCost)}/day` : ""}</span>
					)}
					<span>{daily[daily.length - 1]?.label ?? ""}</span>
				</div>
			</div>
		</section>
	);
});

const ProviderCard = memo(function ProviderCard({ providers }: { readonly providers: readonly ProviderSpend[] }) {
	const { t } = useMessages(messages);
	return (
		<section className="anw-spend__card" aria-label={t("byProvider")}>
			<div className="anw-spend__card-head">
				<h2 className="anw-spend__card-title">{t("byProvider")}</h2>
			</div>
			<div className="anw-spend__list">
				{providers.map((prov) => {
					const color = colorForProvider(prov.id);
					return (
						<div key={prov.id} className="anw-spend__row">
							<div className="anw-spend__row-top">
								<span className="anw-spend__row-name">
									<span className="anw-spend__dot" style={{ background: color }} />
									<span className="anw-spend__row-name-text">{prov.name}</span>
								</span>
								<span className="anw-spend__row-cost">{formatUsd(prov.totalCost)}</span>
							</div>
							<div className="anw-spend__bar-track">
								<div
									className="anw-spend__bar-fill"
									style={{ width: `${Math.max(prov.share * 100, 1.5)}%`, background: color }}
								/>
							</div>
							<div className="anw-spend__row-sub">
								<span>
									{formatPercent(prov.share)} · {prov.turns.toLocaleString()}{" "}
									{prov.turns === 1 ? t("turn") : t("turns")}
								</span>
								<span>
									{t("inputLabel")} {formatUsd(prov.inputCost)} · {t("outputLabel")}{" "}
									{formatUsd(prov.outputCost)}
									{prov.cacheReadCost > 0 ? ` · ${t("cacheReadLabel")} ${formatUsd(prov.cacheReadCost)}` : ""}
									{prov.cacheWriteCost > 0
										? ` · ${t("cacheWriteLabel")} ${formatUsd(prov.cacheWriteCost)}`
										: ""}
								</span>
							</div>
						</div>
					);
				})}
			</div>
		</section>
	);
});

const ModelCard = memo(function ModelCard({ models }: { readonly models: readonly ModelSpend[] }) {
	const { t } = useMessages(messages);
	return (
		<section className="anw-spend__card" aria-label={t("byModel")}>
			<div className="anw-spend__card-head">
				<h2 className="anw-spend__card-title">{t("byModel")}</h2>
			</div>
			<div className="anw-spend__list">
				{models.map((mod) => {
					const color = colorForProvider(mod.providerId);
					const totalTokens = mod.inputTokens + mod.outputTokens + mod.cacheReadTokens + mod.cacheWriteTokens;
					return (
						<div key={mod.id} className="anw-spend__row">
							<div className="anw-spend__row-top">
								<span className="anw-spend__row-name">
									<span className="anw-spend__row-name-text">{mod.model}</span>
									<span className="anw-spend__pill">{mod.providerName}</span>
								</span>
								<span className="anw-spend__row-cost">{formatUsd(mod.totalCost)}</span>
							</div>
							<div className="anw-spend__bar-track">
								<div
									className="anw-spend__bar-fill"
									style={{ width: `${Math.max(mod.share * 100, 1.5)}%`, background: color }}
								/>
							</div>
							<div className="anw-spend__row-sub">
								<span>
									{formatPercent(mod.share)} · {mod.turns.toLocaleString()}{" "}
									{mod.turns === 1 ? t("turn") : t("turns")}
								</span>
								<span>{formatCompactTokens(totalTokens)} tokens</span>
							</div>
						</div>
					);
				})}
			</div>
		</section>
	);
});

const WorkspaceCard = memo(function WorkspaceCard({ workspaces }: { readonly workspaces: readonly WorkspaceSpend[] }) {
	const { t } = useMessages(messages);
	return (
		<section className="anw-spend__card" aria-label={t("byWorkspace")}>
			<div className="anw-spend__card-head">
				<h2 className="anw-spend__card-title">{t("byWorkspace")}</h2>
			</div>
			<div className="anw-spend__ws-list">
				{workspaces.map((ws) => {
					const metaParts: string[] = [];
					if (ws.parentName) metaParts.push(ws.parentName);
					if (ws.goal) metaParts.push(ws.goal);
					const sessionLabel = `${ws.sessionCount} ${ws.sessionCount === 1 ? t("session") : t("sessions")}`;
					metaParts.push(
						ws.archivedSessionCount > 0 && ws.kind !== "session"
							? `${sessionLabel} (${ws.archivedSessionCount} ${t("archivedLabel")})`
							: sessionLabel,
						`${ws.turns.toLocaleString()} ${ws.turns === 1 ? t("turn") : t("turns")}`,
					);
					if (ws.topProvider) metaParts.push(ws.topProvider);

					const archivedTooltip =
						ws.archivedSessionCount > 0 && ws.kind !== "session"
							? `Includes ${ws.archivedSessionCount} ${t("archivedLabel")} (${formatUsd(ws.archivedCost)})`
							: undefined;

					return (
						<div key={ws.id} className="anw-spend__ws-row">
							<div className="anw-spend__ws-main">
								<div className="anw-spend__ws-title-line">
									<span className="anw-spend__ws-name">{ws.name}</span>
									<span className="anw-spend__pill" data-kind={ws.kind}>
										{t(badgeKeyForKind(ws.kind))}
									</span>
									{ws.archived ? (
										<span className="anw-spend__pill" data-kind="archived">
											{t("archivedBadge")}
										</span>
									) : null}
								</div>
								<span className="anw-spend__ws-sub" title={archivedTooltip}>
									{metaParts.join(" · ")}
								</span>
							</div>

							<div className="anw-spend__ws-bar">
								<div className="anw-spend__bar-track">
									<div
										className="anw-spend__bar-fill"
										style={{
											width: `${Math.max(ws.share * 100, 2)}%`,
											background: "var(--spend-accent)",
										}}
									/>
								</div>
								<span className="anw-spend__ws-share">{formatPercent(ws.share)}</span>
							</div>

							<span className="anw-spend__ws-cost">{formatUsd(ws.totalCost)}</span>
						</div>
					);
				})}
			</div>
		</section>
	);
});
