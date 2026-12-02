/** Movie and series titles plus original titles: the columns `metadata_fts` indexes. */
export const SEARCH_TITLE_ROWS = [
	{
		id: "m-star-voyage",
		stableKey: "m-star-voyage",
		title: "Star Voyage",
		originalTitle: "Viaje Estelar",
		type: "movie" as const,
		releaseDate: "2020-01-01",
	},
	{ id: "m-star-series", stableKey: "m-star-series", title: "Star Series", type: "tv_show" as const, releaseDate: "2021-01-01" },
	{ id: "m-starfall", stableKey: "m-starfall", title: "Starfall", type: "movie" as const, releaseDate: "2022-01-01" },
	{
		id: "m-harbor",
		stableKey: "m-harbor",
		title: "Silent Harbor",
		originalTitle: "Puerto Silencioso",
		type: "movie" as const,
		releaseDate: "2023-01-01",
	},
];
