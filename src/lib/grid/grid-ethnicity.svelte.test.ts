import { beforeEach, describe, expect, it, vi } from "vitest";

import * as profilesApi from "#lib/api/users/profiles.ts";
import { FilterEthnicity } from "#lib/model/browse/grid/filters.ts";
import {
	Ethnicity,
	type Profile,
	profileSchema,
} from "#lib/model/users/profiles.ts";
import { gridState } from "./grid-state.svelte";

const getGridMock = vi.hoisted(() => vi.fn());

vi.mock("./grid", () => ({ getGrid: getGridMock }));
vi.mock("#lib/app-data/preferences.svelte.ts", () => ({
	getPreferences: () => Promise.resolve({}),
	preferencesLoaded: () => true,
	preferencesSnapshot: () => ({ geohash: "9q8yyk8ytpxr", stayOnline: true }),
	setPreferences: () => Promise.resolve(),
}));
vi.mock("#lib/location/auto-location.ts", () => ({
	autoLocation: {
		resolveGeohash: (geohash: string) => Promise.resolve(geohash),
	},
}));

const page = (
	ids: number[],
	{ nextPage = null }: { nextPage?: number | null } = {},
) => ({ items: ids.map((id) => ({ id, type: "lazy" })), nextPage });

beforeEach(async () => {
	gridState.reset();
	getGridMock.mockReset();
	getGridMock.mockResolvedValue(page([1]));
	await gridState.refresh();
	getGridMock.mockClear();
});

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

describe("local ethnicity filtering", () => {
	it("checks loaded profiles, filters subsequent pages, and restores tiles without a grid reload", async () => {
		const firstProfile = deferred<Profile>();
		using getProfile = vi
			.spyOn(profilesApi, "getProfile")
			.mockImplementation((profileId) => {
				if (profileId === 1) return firstProfile.promise;
				return Promise.resolve(
					profileSchema.parse({
						profileId,
						ethnicity: profileId === 3 ? Ethnicity.Asian : null,
					}),
				);
			});
		getGridMock.mockResolvedValueOnce(page([1, 2], { nextPage: 2 }));
		await gridState.refresh();
		expect(getProfile).not.toHaveBeenCalled();
		getGridMock.mockClear();

		gridState.filters.set({
			ethnicityEnabled: true,
			ethnicities: [Ethnicity.Asian],
		});
		expect(gridState.checkingEthnicities).toBe(true);
		expect(gridState.profiles).toEqual([]);
		firstProfile.resolve(
			profileSchema.parse({ profileId: 1, ethnicity: Ethnicity.Asian }),
		);
		await vi.waitFor(() =>
			expect(gridState.checkingEthnicities).toBe(false),
		);
		expect(gridState.profiles.map(({ id }) => id)).toEqual([1]);
		expect(getGridMock).not.toHaveBeenCalled();

		getGridMock.mockResolvedValueOnce(page([3, 4]));
		await gridState.paging.run();
		await vi.waitFor(() =>
			expect(gridState.checkingEthnicities).toBe(false),
		);
		expect(gridState.profiles.map(({ id }) => id)).toEqual([1, 3]);
		expect(getGridMock).toHaveBeenCalledExactlyOnceWith({
			nearbyGeoHash: "9q8yyk8ytpxr",
			pageNumber: 2,
		});

		gridState.filters.set({ ethnicities: [FilterEthnicity.NotSpecified] });
		expect(gridState.profiles.map(({ id }) => id)).toEqual([2, 4]);
		gridState.filters.set({ ethnicityEnabled: false });
		expect(gridState.profiles.map(({ id }) => id)).toEqual([1, 2, 3, 4]);
		expect(getProfile).toHaveBeenCalledTimes(4);
		expect(getGridMock).toHaveBeenCalledOnce();
	});

	it("pauses after a lookup error and retries unchecked profiles", async () => {
		using getProfile = vi
			.spyOn(profilesApi, "getProfile")
			.mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValueOnce(
				profileSchema.parse({ profileId: 1, ethnicity: null }),
			);
		gridState.filters.set({
			ethnicityEnabled: true,
			ethnicities: [FilterEthnicity.NotSpecified],
		});
		await vi.waitFor(() =>
			expect(gridState.ethnicityCheckFailed).toBe(true),
		);
		expect(gridState.profiles).toEqual([]);
		expect(getProfile).toHaveBeenCalledTimes(1);

		gridState.retryEthnicityChecks();
		await vi.waitFor(() =>
			expect(gridState.profiles.map(({ id }) => id)).toEqual([1]),
		);
		expect(gridState.ethnicityCheckFailed).toBe(false);
	});

	it("stops starting profile requests when the filter is turned off", async () => {
		const release = deferred<void>();
		using getProfile = vi
			.spyOn(profilesApi, "getProfile")
			.mockImplementation(async (profileId) => {
				await release.promise;
				return profileSchema.parse({
					profileId,
					ethnicity: Ethnicity.Asian,
				});
			});
		getGridMock.mockResolvedValueOnce(page([1, 2, 3, 4, 5]));
		await gridState.refresh();
		gridState.filters.set({
			ethnicityEnabled: true,
			ethnicities: [Ethnicity.Asian],
		});
		expect(getProfile).toHaveBeenCalledTimes(4);

		gridState.filters.set({ ethnicityEnabled: false });
		release.resolve();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(getProfile).toHaveBeenCalledTimes(4);
		expect(gridState.profiles.map(({ id }) => id)).toEqual([1, 2, 3, 4, 5]);
	});
});
