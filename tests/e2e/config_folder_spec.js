const helpers = require("./helpers/global-setup");

const baseUrl = `http://localhost:${process.env.MM_PORT || 8080}`;

describe("Files in the config folder", () => {
	beforeAll(async () => {
		await helpers.startApplication("tests/configs/default.js");
	});
	afterAll(async () => {
		await helpers.stopApplication();
	});

	it.each([
		"/config/locations.json",
		"/config/packages.json",
		"/config/config.js.sample",
		"/CONFIG/locations.json",
		"/config/locations%2ejson",
		"/config/./locations.json",
		"/config//locations.json",
		"/config/newsfeed/../locations.json",
		"/config/newsfeed/%2e%2e/locations.json"
	])("should not serve %s", async (path) => {
		const res = await fetch(`${baseUrl}${path}`);
		expect(res.status).toBe(404);
	});

	it.each(["/config/newsfeed/newsfeed.css", "/config/newsfeed/newsfeed.njk", "/config/config.custom.sample.js"])("should still serve %s", async (path) => {
		const res = await fetch(`${baseUrl}${path}`);
		expect(res.status).toBe(200);
	});

	it("should still answer /config with the running configuration", async () => {
		for (const path of ["/config", "/config/"]) {
			const res = await fetch(`${baseUrl}${path}`);
			expect(res.status).toBe(200);
			expect(await res.json()).toHaveProperty("modules");
		}
	});
});
