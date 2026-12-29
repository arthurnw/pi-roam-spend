import { homePath, useMessages } from "@earendil-works/pi-roam/v1/web";
import type { HomeTileProps, PixelGlyph } from "@earendil-works/pi-roam/v1/web/home";
import { useLayoutEffect } from "react";
import { SpendApp } from "./contract.ts";
import { messages } from "./messages.ts";

/** Rising spend bars on Pi Roam's 5×5 pixel grid. */
const SPEND_GLYPH: PixelGlyph = {
	columns: 5,
	cells: [
		[0, 3, "blue"],
		[0, 4, "blue"],
		[1, 2, "cyan"],
		[1, 3, "cyan"],
		[1, 4, "cyan"],
		[2, 1, "yellow"],
		[2, 2, "yellow"],
		[2, 3, "yellow"],
		[2, 4, "yellow"],
		[3, 2, "coral"],
		[3, 3, "coral"],
		[3, 4, "coral"],
		[4, 0, "cyan"],
		[4, 1, "cyan"],
		[4, 2, "cyan"],
		[4, 3, "cyan"],
		[4, 4, "cyan"],
	],
};

export function SpendTile({ onTile }: HomeTileProps) {
	const { t } = useMessages(messages);
	const title = t("app");
	useLayoutEffect(() => onTile({ title, glyph: SPEND_GLYPH, path: homePath([], SpendApp) }), [onTile, title]);
	return null;
}
