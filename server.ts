import {
	type Admission,
	allow,
	constant,
	defineFacet,
	deny,
	type PiRoamPrincipal,
	type Watchable,
} from "@earendil-works/pi-roam/v1";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { SpendService, type SpendSnapshot } from "./contract.ts";
import { messages } from "./messages.ts";
import { SpendAggregator } from "./src/aggregator.ts";

const ALLOWED: Admission<Record<string, never>> = allow({});
const DENIED: Admission<never> = deny("spend: sign in required", messages.message("notAllowed"));

function admitSpend(
	_params: Record<string, never>,
	principal: PiRoamPrincipal,
): Watchable<Admission<Record<string, never>>> {
	return constant(principal.kind === "person" ? ALLOWED : DENIED);
}

export default defineFacet((host) => {
	const aggregators = new Map<string, SpendAggregator>();
	const inFlight = new Map<string, Promise<SpendSnapshot>>();

	function getAggregator(dataDir: string): SpendAggregator {
		let agg = aggregators.get(dataDir);
		if (!agg) {
			agg = new SpendAggregator(dataDir);
			aggregators.set(dataDir, agg);
		}
		return agg;
	}

	host.serve(
		SpendService,
		(_params, _principal, _admitted, objSelf) => {
			const runtime = objSelf.registry(ServerRuntime);
			return {
				snapshot: async ({ tzOffsetMinutes, forceRefresh }) => {
					const dataDir = runtime.value.dataDir;
					const key = `${dataDir}|${tzOffsetMinutes ?? ""}|${forceRefresh ? "1" : "0"}`;
					const existing = inFlight.get(key);
					if (existing) return existing;

					const agg = getAggregator(dataDir);
					const promise = agg
						.snapshotAsync({
							...(tzOffsetMinutes !== undefined ? { tzOffsetMinutes } : {}),
							...(forceRefresh !== undefined ? { forceRefresh } : {}),
						})
						.finally(() => {
							if (inFlight.get(key) === promise) inFlight.delete(key);
						});
					inFlight.set(key, promise);
					return promise;
				},
			};
		},
		{ admit: admitSpend },
	);
});
