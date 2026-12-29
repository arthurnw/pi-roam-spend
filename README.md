# Spend

Pi Roam plugin that shows total usage cost and 7d / 30d / all-time breakdowns across Pi Roam, grouped by provider, model, and workspace/coordinator.

## What it does

- **Read-only SQLite aggregator**: Scans worker stores (`workers/<session>/store.sqlite`) read-only via `node:sqlite` with in-memory `(mtimeMs, size)` (plus WAL) caching so repeated loads are instant.
- **Accurate windowing**: Uses actual turn timestamps from `pi.assistant` entries and reconciles any non-entry ledger deltas (such as prompt cache warming) from `pi.usage`.
- **Metadata resolution**: Resolves human provider names and rolls up coordinator child threads under their coordinator workspace using `server/store.sqlite`.
- **Home tile & Elanor UI**: Adds a 1-click **Spend** tile on Home with a KPI strip, stacked daily bar chart, provider breakdown, model breakdown, and workspace/coordinator rollup.

## Development

```bash
npm run check
npm test
```
