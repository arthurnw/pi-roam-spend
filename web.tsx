import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { appView, MonitoringIcon } from "@earendil-works/pi-roam/v1/web";
import { homePart } from "@earendil-works/pi-roam/v1/web/home";
import { SpendApp } from "./contract.ts";
import { SpendTile } from "./home-tile.tsx";
import { messages } from "./messages.ts";
import { spendPlugin } from "./plugin.ts";
import { SpendAppView } from "./src/spend-app.tsx";

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);

	appView(self, {
		id: SpendApp,
		title: messages.message("app"),
		icon: MonitoringIcon,
		component: SpendAppView,
	});

	homePart(self, {
		slot: "tile",
		part: spendPlugin.id("tile"),
		component: SpendTile,
	});
});
