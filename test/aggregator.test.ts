import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
	aggregateWindow,
	isWorkspaceArchived,
	localDateKey,
	parseWorkerDatabase,
	readServerMetadata,
	resolveProviderName,
	resolveWorkspaceGroup,
	type ServerMetadata,
	type SessionTurns,
	SpendAggregator,
	type TurnUsage,
} from "../src/aggregator.ts";

const DAY_MS = 86_400_000;

function makeTurn(overrides: Partial<TurnUsage> & { ts: number }): TurnUsage {
	return {
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		inputCost: 0.1,
		outputCost: 0.2,
		cacheReadCost: 0.05,
		cacheWriteCost: 0.02,
		totalCost: 0.37,
		inputTokens: 1000,
		outputTokens: 500,
		cacheReadTokens: 4000,
		cacheWriteTokens: 200,
		turns: 1,
		...overrides,
	};
}

function makeMetadata(): ServerMetadata {
	const providerNames = new Map<string, string>([
		["anthropic", "Anthropic"],
		["google", "Google"],
		["openai-codex", "OpenAI Codex"],
	]);

	const workspaces = new Map([
		[
			"root",
			{
				workspace: "root",
				kind: "pi.things.pi",
				name: "Root",
				parent: "",
				pathText: "root/",
				archived: 0,
			},
		],
		[
			"proj-1",
			{
				workspace: "proj-1",
				kind: "pi.coding.project",
				name: "Pi Roam",
				parent: "root",
				pathText: "root/proj-1/",
				archived: 0,
			},
		],
		[
			"coord-1",
			{
				workspace: "coord-1",
				kind: "anw.coordinators.workspace",
				name: "Build Spend",
				parent: "proj-1",
				pathText: "root/proj-1/coord-1/",
				archived: 0,
			},
		],
		[
			"sess-coord-main",
			{
				workspace: "sess-coord-main",
				kind: "pi.sessions.session",
				name: "Coordinator",
				parent: "coord-1",
				pathText: "root/proj-1/coord-1/sess-coord-main/",
				archived: 0,
			},
		],
		[
			"sess-coord-thread",
			{
				workspace: "sess-coord-thread",
				kind: "pi.sessions.session",
				name: "Implement UI",
				parent: "coord-1",
				pathText: "root/proj-1/coord-1/sess-coord-thread/",
				archived: 0,
			},
		],
		[
			"sess-proj",
			{
				workspace: "sess-proj",
				kind: "pi.sessions.session",
				name: "Quick fix",
				parent: "proj-1",
				pathText: "root/proj-1/sess-proj/",
				archived: 0,
			},
		],
		[
			"sess-standalone",
			{
				workspace: "sess-standalone",
				kind: "pi.sessions.session",
				name: "Standalone chat",
				parent: "root",
				pathText: "root/sess-standalone/",
				archived: 0,
			},
		],
	]);

	const coordinators = new Map([["coord-1", { place: "coord-1", goal: "Ship Spend plugin" }]]);

	return { providerNames, workspaces, coordinators };
}

function createSyntheticWorkerDb(
	dbPath: string,
	entries: Array<{
		provider: string;
		model: string;
		timestamp: number;
		inputCost: number;
		outputCost: number;
		cacheReadCost?: number;
		cacheWriteCost?: number;
		totalCost: number;
	}>,
	usageDoc?: Record<string, unknown>,
): void {
	fs.mkdirSync(path.dirname(dbPath), { recursive: true });
	const db = new DatabaseSync(dbPath);
	try {
		db.exec(`
			CREATE TABLE "pi.harness.durable:entries" (
				id INTEGER PRIMARY KEY,
				conversation_id INTEGER NOT NULL,
				commit_seq INTEGER NOT NULL,
				record TEXT NOT NULL,
				"record$v" INTEGER NOT NULL,
				"$v" INTEGER NOT NULL
			);
			CREATE TABLE chord_documents (
				id INTEGER PRIMARY KEY,
				owner TEXT NOT NULL,
				namespace TEXT NOT NULL,
				kind TEXT NOT NULL,
				key TEXT NOT NULL,
				history TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				retired_at INTEGER,
				meta TEXT,
				revision INTEGER NOT NULL,
				version INTEGER NOT NULL,
				fingerprint TEXT NOT NULL
			);
			CREATE TABLE chord_revisions (
				document_id INTEGER NOT NULL,
				seq INTEGER NOT NULL,
				kind TEXT NOT NULL,
				version INTEGER NOT NULL,
				content TEXT NOT NULL,
				PRIMARY KEY (document_id, seq)
			);
		`);

		const insertEntry = db.prepare(
			`INSERT INTO "pi.harness.durable:entries" (id, conversation_id, commit_seq, record, "record$v", "$v") VALUES (?, 1, ?, ?, 1, 1)`,
		);
		entries.forEach((e, idx) => {
			const record = {
				kind: "pi.assistant",
				id: idx + 1,
				conversationId: 1,
				model: [
					{
						role: "assistant",
						provider: e.provider,
						model: e.model,
						timestamp: e.timestamp,
						usage: {
							input: 1000,
							output: 200,
							cacheRead: 500,
							cacheWrite: 0,
							cost: {
								input: e.inputCost,
								output: e.outputCost,
								cacheRead: e.cacheReadCost ?? 0,
								cacheWrite: e.cacheWriteCost ?? 0,
								total: e.totalCost,
							},
						},
					},
				],
			};
			insertEntry.run(idx + 1, idx + 1, JSON.stringify(record));
		});

		if (usageDoc) {
			db.prepare(
				`INSERT INTO chord_documents (id, owner, namespace, kind, key, history, created_at, revision, version, fingerprint)
				 VALUES (1, 'pi.harness.durable', 'conversation:1', 'pi.usage', '', 'latest', 1, 1, 1, 'fp')`,
			).run();
			db.prepare(
				`INSERT INTO chord_revisions (document_id, seq, kind, version, content) VALUES (1, 10, 'base', 1, ?)`,
			).run(JSON.stringify(usageDoc));
		}
	} finally {
		db.close();
	}
}

describe("Spend aggregation & window filtering", () => {
	const nowMs = Date.parse("2026-12-29T18:00:00Z");

	it("filters 7d, 30d, and all-time windows accurately and matches daily totals", () => {
		const meta = makeMetadata();
		const sessions: SessionTurns[] = [
			{
				sessionId: "sess-coord-main",
				turns: [
					// Today (inside 7d, 30d, all)
					makeTurn({ ts: nowMs - 2 * 3600_000, provider: "google", model: "gemini-4-neon", totalCost: 10.0 }),
					// 3 days ago (inside 7d, 30d, all)
					makeTurn({ ts: nowMs - 3 * DAY_MS, provider: "anthropic", model: "claude-sonnet-4-5", totalCost: 5.0 }),
					// 15 days ago (outside 7d, inside 30d, all)
					makeTurn({ ts: nowMs - 15 * DAY_MS, provider: "openai-codex", model: "gpt-5.3-codex", totalCost: 20.0 }),
					// 45 days ago (outside 7d & 30d, inside all)
					makeTurn({ ts: nowMs - 45 * DAY_MS, provider: "anthropic", model: "claude-opus-4-5", totalCost: 40.0 }),
				],
			},
		];

		const w7 = aggregateWindow(sessions, meta, "7d", nowMs, 0);
		const w30 = aggregateWindow(sessions, meta, "30d", nowMs, 0);
		const wAll = aggregateWindow(sessions, meta, "all", nowMs, 0);

		assert.equal(w7.totals.totalCost, 15.0);
		assert.equal(w7.totals.turns, 2);
		assert.equal(w7.daily.length, 7);
		assert.equal(Number(w7.daily.reduce((sum, d) => sum + d.totalCost, 0).toFixed(6)), w7.totals.totalCost);

		assert.equal(w30.totals.totalCost, 35.0);
		assert.equal(w30.totals.turns, 3);
		assert.equal(w30.daily.length, 30);
		assert.equal(Number(w30.daily.reduce((sum, d) => sum + d.totalCost, 0).toFixed(6)), w30.totals.totalCost);

		assert.equal(wAll.totals.totalCost, 75.0);
		assert.equal(wAll.totals.turns, 4);
		assert.equal(Number(wAll.daily.reduce((sum, d) => sum + d.totalCost, 0).toFixed(6)), wAll.totals.totalCost);
	});

	it("rolls up coordinator child threads under their coordinator workspace", () => {
		const meta = makeMetadata();
		const sessions: SessionTurns[] = [
			{
				sessionId: "sess-coord-main",
				turns: [makeTurn({ ts: nowMs - 1000, provider: "google", model: "gemini-4-neon", totalCost: 12.0 })],
			},
			{
				sessionId: "sess-coord-thread",
				turns: [makeTurn({ ts: nowMs - 2000, provider: "google", model: "gemini-4-neon", totalCost: 8.0 })],
			},
			{
				sessionId: "sess-proj",
				turns: [makeTurn({ ts: nowMs - 3000, provider: "anthropic", model: "claude-sonnet-4-5", totalCost: 4.0 })],
			},
			{
				sessionId: "sess-standalone",
				turns: [makeTurn({ ts: nowMs - 4000, provider: "openai-codex", model: "gpt-5.3-codex", totalCost: 2.0 })],
			},
			{
				sessionId: "sess-deleted",
				turns: [makeTurn({ ts: nowMs - 5000, provider: "anthropic", model: "claude-sonnet-4-5", totalCost: 1.0 })],
			},
		];

		const w7 = aggregateWindow(sessions, meta, "7d", nowMs, 0);
		assert.equal(w7.byWorkspace.length, 4);

		const coord = w7.byWorkspace[0];
		assert.equal(coord?.id, "coord-1");
		assert.equal(coord?.kind, "coordinator");
		assert.equal(coord?.name, "Build Spend");
		assert.equal(coord?.parentName, "Pi Roam");
		assert.equal(coord?.goal, "Ship Spend plugin");
		assert.equal(coord?.sessionCount, 2);
		assert.equal(coord?.totalCost, 20.0);
		assert.equal(coord?.topProvider, "Google");

		const proj = w7.byWorkspace[1];
		assert.equal(proj?.id, "proj-1");
		assert.equal(proj?.kind, "project");
		assert.equal(proj?.totalCost, 4.0);

		const standalone = w7.byWorkspace[2];
		assert.equal(standalone?.id, "sess-standalone");
		assert.equal(standalone?.kind, "session");
		assert.equal(standalone?.totalCost, 2.0);

		const unassigned = w7.byWorkspace[3];
		assert.equal(unassigned?.id, "__unassigned__");
		assert.equal(unassigned?.kind, "other");
		assert.equal(unassigned?.totalCost, 1.0);
	});

	it("resolves provider human names and workspace groups cleanly", () => {
		const meta = makeMetadata();
		assert.equal(resolveProviderName("openai-codex", meta.providerNames), "OpenAI Codex");
		assert.equal(resolveProviderName("openrouter", meta.providerNames), "OpenRouter");
		assert.equal(resolveProviderName("custom-local-llm", meta.providerNames), "Custom Local Llm");

		const group = resolveWorkspaceGroup("sess-coord-thread", meta);
		assert.equal(group.id, "coord-1");
		assert.equal(group.kind, "coordinator");
	});

	it("keeps archived child sessions in coordinator rollups and Pi-wide totals", () => {
		const base = makeMetadata();
		const workspaces = new Map(base.workspaces);
		workspaces.set("sess-coord-archived-1", {
			workspace: "sess-coord-archived-1",
			kind: "pi.sessions.session",
			name: "Archived thread (flag)",
			parent: "coord-1",
			pathText: "root/proj-1/coord-1/sess-coord-archived-1/",
			archived: 1,
			archivedAt: nowMs - 10_000,
		});
		workspaces.set("sess-coord-archived-2", {
			workspace: "sess-coord-archived-2",
			kind: "pi.sessions.session",
			name: "Archived thread (archivedAt only, empty pathText)",
			parent: "coord-1",
			pathText: "",
			archived: 0,
			archivedAt: nowMs - 5_000,
		});
		workspaces.set("sess-standalone-archived", {
			workspace: "sess-standalone-archived",
			kind: "pi.sessions.session",
			name: "Old standalone chat",
			parent: "root",
			pathText: "root/sess-standalone-archived/",
			archived: 1,
			archivedAt: nowMs - 20_000,
		});

		const sessionCoordinators = new Map<string, string>([["sess-coord-notes-only", "coord-1"]]);
		const meta: ServerMetadata = {
			...base,
			workspaces,
			sessionCoordinators,
		};

		assert.equal(isWorkspaceArchived(workspaces.get("sess-coord-main")), false);
		assert.equal(isWorkspaceArchived(workspaces.get("sess-coord-archived-1")), true);
		assert.equal(isWorkspaceArchived(workspaces.get("sess-coord-archived-2")), true);

		const sessions: SessionTurns[] = [
			{
				sessionId: "sess-coord-main",
				turns: [makeTurn({ ts: nowMs - 1000, provider: "google", model: "gemini-4-neon", totalCost: 10.0 })],
			},
			{
				sessionId: "sess-coord-archived-1",
				turns: [makeTurn({ ts: nowMs - 2000, provider: "anthropic", model: "claude-sonnet-4-5", totalCost: 15.0 })],
			},
			{
				sessionId: "sess-coord-archived-2",
				turns: [
					makeTurn({ ts: nowMs - 12 * DAY_MS, provider: "openai-codex", model: "gpt-5.3-codex", totalCost: 7.5 }),
				],
			},
			{
				// Missing from workspaces table, but present in coordinator notes fallback.
				sessionId: "sess-coord-notes-only",
				turns: [makeTurn({ ts: nowMs - 3000, provider: "google", model: "gemini-4-neon", totalCost: 4.5 })],
			},
			{
				sessionId: "sess-standalone-archived",
				turns: [makeTurn({ ts: nowMs - 4000, provider: "anthropic", model: "claude-sonnet-4-5", totalCost: 3.0 })],
			},
		];

		// 7d window includes active main (10) + archived-1 (15) + notes-only (4.5) + standalone-archived (3) = 32.5.
		const w7 = aggregateWindow(sessions, meta, "7d", nowMs, 0);
		assert.equal(w7.totals.totalCost, 32.5);
		assert.equal(w7.totals.sessions, 4);
		assert.equal(
			w7.byWorkspace.find((w) => w.id === "__unassigned__"),
			undefined,
		);

		const coord7 = w7.byWorkspace.find((w) => w.id === "coord-1");
		assert.ok(coord7);
		assert.equal(coord7.totalCost, 29.5);
		assert.equal(coord7.sessionCount, 3);
		assert.equal(coord7.archivedSessionCount, 1);
		assert.equal(coord7.archivedCost, 15.0);
		assert.equal(coord7.archived, false);

		const standalone7 = w7.byWorkspace.find((w) => w.id === "sess-standalone-archived");
		assert.ok(standalone7);
		assert.equal(standalone7.totalCost, 3.0);
		assert.equal(standalone7.archived, true);
		assert.equal(standalone7.archivedSessionCount, 1);
		assert.equal(standalone7.archivedCost, 3.0);

		// 30d & all-time include archived-2 (12 days ago, +7.5) under coord-1 as well -> total 40.0, coord 37.0.
		const w30 = aggregateWindow(sessions, meta, "30d", nowMs, 0);
		assert.equal(w30.totals.totalCost, 40.0);
		assert.equal(w30.byProvider.find((p) => p.id === "openai-codex")?.totalCost, 7.5);
		assert.equal(w30.byModel.find((m) => m.id === "openai-codex/gpt-5.3-codex")?.totalCost, 7.5);

		const coord30 = w30.byWorkspace.find((w) => w.id === "coord-1");
		assert.ok(coord30);
		assert.equal(coord30.totalCost, 37.0);
		assert.equal(coord30.sessionCount, 4);
		assert.equal(coord30.archivedSessionCount, 2);
		assert.equal(coord30.archivedCost, 22.5);

		const wAll = aggregateWindow(sessions, meta, "all", nowMs, 0);
		assert.equal(wAll.totals.totalCost, 40.0);
		assert.equal(wAll.byWorkspace.find((w) => w.id === "coord-1")?.totalCost, 37.0);
	});

	it("buckets timestamps using the requested timezone offset", () => {
		// 2026-12-29T03:00:00Z is Dec 29 in UTC (offset 0), but Dec 28 19:00 in PST (offset +480).
		const ts = Date.parse("2026-12-29T03:00:00Z");
		assert.equal(localDateKey(ts, 0), "2026-12-29");
		assert.equal(localDateKey(ts, 480), "2026-12-28");
	});
});

describe("SQLite worker parsing & caching", () => {
	it("reconciles pi.usage deltas (e.g. cache warming) and caches by (mtimeMs, size)", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "anw-spend-test-"));
		try {
			const nowMs = Date.parse("2026-12-29T18:00:00Z");
			const workerDb = path.join(tmpDir, "workers", "sess-1", "store.sqlite");

			createSyntheticWorkerDb(
				workerDb,
				[
					{
						provider: "anthropic",
						model: "claude-sonnet-4-5",
						timestamp: nowMs - 1000,
						inputCost: 1.0,
						outputCost: 0.5,
						totalCost: 1.5,
					},
				],
				{
					models: {
						"anthropic/claude-sonnet-4-5": {
							input: 1500,
							output: 200,
							cacheRead: 5000,
							cacheWrite: 0,
							cost: {
								input: 1.0,
								output: 0.5,
								cacheRead: 0.5,
								cacheWrite: 0,
								total: 2.0,
							},
						},
					},
					tools: {},
				},
			);

			const parsed = parseWorkerDatabase(workerDb, nowMs);
			const totalCost = parsed.reduce((sum, t) => sum + t.totalCost, 0);
			assert.equal(Number(totalCost.toFixed(4)), 2.0);
			assert.equal(parsed.length, 2); // 1 assistant turn + 1 reconciled cache-warming delta

			const agg = new SpendAggregator(tmpDir);
			const first = agg.snapshot({ nowMs, tzOffsetMinutes: 0 });
			assert.equal(first.workerCount, 1);
			assert.equal(first.cachedWorkerCount, 0);
			assert.equal(Number(first.windows.all.totals.totalCost.toFixed(4)), 2.0);
			assert.equal(first.windows.all.byProvider[0]?.name, "Anthropic");

			// Second read without file changes hits in-memory cache.
			const second = agg.snapshot({ nowMs, tzOffsetMinutes: 0 });
			assert.equal(second.workerCount, 1);
			assert.equal(second.cachedWorkerCount, 1);
			assert.equal(Number(second.windows.all.totals.totalCost.toFixed(4)), 2.0);

			// Force refresh bypasses cache.
			const forced = agg.snapshot({ nowMs, tzOffsetMinutes: 0, forceRefresh: true });
			assert.equal(forced.cachedWorkerCount, 0);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("reads archived child sessions and coordinator notes from server/store.sqlite", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "anw-spend-archived-test-"));
		try {
			const nowMs = Date.parse("2026-12-29T18:00:00Z");
			const serverDbPath = path.join(tmpDir, "server", "store.sqlite");
			fs.mkdirSync(path.dirname(serverDbPath), { recursive: true });

			const sdb = new DatabaseSync(serverDbPath);
			try {
				sdb.exec(`
					CREATE TABLE "pi.things.store:pi.things.workspaces" (
						workspace TEXT PRIMARY KEY,
						kind TEXT NOT NULL,
						name TEXT NOT NULL,
						parent TEXT NOT NULL,
						pathText TEXT NOT NULL,
						archived INTEGER NOT NULL DEFAULT 0,
						archivedAt INTEGER NOT NULL DEFAULT 0
					);
					CREATE TABLE "anw.coordinators.store:anw.coordinators.workspaces" (
						coordinator TEXT PRIMARY KEY,
						place TEXT NOT NULL,
						goal TEXT NOT NULL,
						session TEXT NOT NULL
					);
					CREATE TABLE "anw.coordinators.store:anw.coordinators.notes" (
						coordinator TEXT NOT NULL,
						session TEXT NOT NULL,
						PRIMARY KEY (coordinator, session)
					);
				`);
				const insertWs = sdb.prepare(
					`INSERT INTO "pi.things.store:pi.things.workspaces" (workspace, kind, name, parent, pathText, archived, archivedAt) VALUES (?, ?, ?, ?, ?, ?, ?)`,
				);
				insertWs.run("root", "pi.things.pi", "Root", "", "root/", 0, 0);
				insertWs.run(
					"coord-place",
					"anw.coordinators.workspace",
					"Pi Roam Setup",
					"root",
					"root/coord-place/",
					0,
					0,
				);
				insertWs.run(
					"sess-active",
					"pi.sessions.session",
					"Active thread",
					"coord-place",
					"root/coord-place/sess-active/",
					0,
					0,
				);
				insertWs.run(
					"sess-archived",
					"pi.sessions.session",
					"Archived thread",
					"coord-place",
					"root/coord-place/sess-archived/",
					1,
					nowMs - 1000,
				);

				sdb.prepare(
					`INSERT INTO "anw.coordinators.store:anw.coordinators.workspaces" (coordinator, place, goal, session) VALUES (?, ?, ?, ?)`,
				).run("coord-id", "coord-place", "Ship Spend", "sess-active");
				sdb.prepare(
					`INSERT INTO "anw.coordinators.store:anw.coordinators.notes" (coordinator, session) VALUES (?, ?)`,
				).run("coord-id", "sess-archived");
				sdb.prepare(
					`INSERT INTO "anw.coordinators.store:anw.coordinators.notes" (coordinator, session) VALUES (?, ?)`,
				).run("coord-id", "sess-note-only");
			} finally {
				sdb.close();
			}

			createSyntheticWorkerDb(path.join(tmpDir, "workers", "sess-active", "store.sqlite"), [
				{
					provider: "google",
					model: "gemini-4-neon",
					timestamp: nowMs - 2000,
					inputCost: 1,
					outputCost: 1,
					totalCost: 2,
				},
			]);
			createSyntheticWorkerDb(path.join(tmpDir, "workers", "sess-archived", "store.sqlite"), [
				{
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					timestamp: nowMs - 3000,
					inputCost: 3,
					outputCost: 2,
					totalCost: 5,
				},
			]);
			createSyntheticWorkerDb(path.join(tmpDir, "workers", "sess-note-only", "store.sqlite"), [
				{
					provider: "google",
					model: "gemini-4-neon",
					timestamp: nowMs - 4000,
					inputCost: 1,
					outputCost: 2,
					totalCost: 3,
				},
			]);

			const meta = readServerMetadata(serverDbPath);
			assert.equal(meta.sessionCoordinators?.get("sess-archived"), "coord-place");
			assert.equal(meta.sessionCoordinators?.get("sess-note-only"), "coord-place");

			const agg = new SpendAggregator(tmpDir);
			const snap = agg.snapshot({ nowMs, tzOffsetMinutes: 0 });
			assert.equal(snap.workerCount, 3);
			assert.equal(snap.windows.all.totals.totalCost, 10);
			assert.equal(snap.windows.all.byWorkspace.length, 1);

			const coord = snap.windows.all.byWorkspace[0];
			assert.equal(coord?.id, "coord-place");
			assert.equal(coord?.kind, "coordinator");
			assert.equal(coord?.sessionCount, 3);
			assert.equal(coord?.archivedSessionCount, 1);
			assert.equal(coord?.archivedCost, 5);
			assert.equal(coord?.totalCost, 10);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("snapshotAsync scans workers without blocking, caches unchanged DBs, and evicts deleted workers", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spend-async-test-"));
		try {
			const nowMs = Date.UTC(2026, 3, 21, 18, 0, 0);
			for (let i = 0; i < 6; i++) {
				createSyntheticWorkerDb(path.join(tmpDir, "workers", `sess-${i}`, "store.sqlite"), [
					{
						provider: "anthropic",
						model: "claude-sonnet-4-5",
						timestamp: nowMs - i * 1000,
						inputCost: 0.5,
						outputCost: 0.5,
						totalCost: 1,
					},
				]);
			}

			const agg = new SpendAggregator(tmpDir);
			const first = await agg.snapshotAsync({ nowMs, tzOffsetMinutes: 0 });
			assert.equal(first.workerCount, 6);
			assert.equal(first.cachedWorkerCount, 0);
			assert.equal(first.windows.all.totals.totalCost, 6);

			const second = await agg.snapshotAsync({ nowMs, tzOffsetMinutes: 0 });
			assert.equal(second.workerCount, 6);
			assert.equal(second.cachedWorkerCount, 6);

			fs.rmSync(path.join(tmpDir, "workers", "sess-0"), { recursive: true, force: true });
			const third = await agg.snapshotAsync({ nowMs, tzOffsetMinutes: 0 });
			assert.equal(third.workerCount, 5);
			assert.equal(third.cachedWorkerCount, 5);
			assert.equal(third.windows.all.totals.totalCost, 5);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
