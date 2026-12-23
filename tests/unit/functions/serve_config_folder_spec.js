const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const express = require("express");
const { serveConfigFolder } = require("../../../js/config_folder");

describe("serveConfigFolder", () => {
	let folder;
	let server;
	let baseUrl;

	beforeAll(async () => {
		folder = fs.mkdtempSync(path.join(os.tmpdir(), "mm-config-"));
		for (const name of [
			"config.js", "custom.css", "logo.PNG",
			"secrets.json", "users.json", "ecosystem.json", "ecosystem-freeze.json", "ecosystem-freeze.json.tmp",
			"packages.json", "locations.json", ".api_token", "config.js-old", "config.js.template", "notes", "backup.zip"
		]) {
			fs.writeFileSync(path.join(folder, name), "content");
		}
		fs.mkdirSync(path.join(folder, "MMM-Test", "translations"), { recursive: true });
		fs.writeFileSync(path.join(folder, "MMM-Test", "test.njk"), "content");
		fs.writeFileSync(path.join(folder, "MMM-Test", "translations", "en.json"), "{}");
		const app = express();
		serveConfigFolder(app, folder);
		await new Promise((resolve) => {
			server = app.listen(0, "127.0.0.1", resolve);
		});
		baseUrl = `http://127.0.0.1:${server.address().port}/config`;
	});

	// fetch() resolves "..", "." and "%2e%2e" itself, so send the path as it is
	const rawStatus = (name) => new Promise((resolve, reject) => {
		http.get({ host: "127.0.0.1", port: server.address().port, path: `/config/${name}` }, (res) => {
			res.resume();
			resolve(res.statusCode);
		}).on("error", reject);
	});

	afterAll(async () => {
		await new Promise((resolve) => server.close(resolve));
		fs.rmSync(folder, { recursive: true, force: true });
	});

	it.each([
		"secrets.json", "users.json", "ecosystem.json", "ecosystem-freeze.json", "ecosystem-freeze.json.tmp",
		"packages.json", "locations.json", ".api_token", "config.js-old", "config.js.template", "notes", "backup.zip",
		"SECRETS.JSON", "secrets%2Ejson", "secrets.json/", "secrets.json?a.js", "secrets.json%23.js", "secrets.json%3F.js"
	])("does not serve %s", async (name) => {
		const res = await fetch(`${baseUrl}/${name}`);
		expect(res.status).toBe(404);
	});

	it.each([
		"MMM-Test/../secrets.json", "MMM-Test/%2e%2e/secrets.json", "MMM-Test%2f..%2fsecrets.json", "MMM-Test/..%2Fsecrets.json",
		"./secrets.json", "/secrets.json", "//secrets.json", "%2e/secrets.json", "secrets.json/.", "secrets.json%2f", "x/../users.json",
		"MMM-Test/translations/../../users.json", "%zz/secrets.json"
	])("does not serve saved data through the path %s", async (name) => {
		expect(await rawStatus(name)).toBeGreaterThanOrEqual(400);
	});

	it.each(["MMM-Test/../../outside.js", "%2e%2e/outside.js", "secrets.json%00.js"])("does not leave the folder through %s", async (name) => {
		expect(await rawStatus(name)).toBeGreaterThanOrEqual(400);
	});

	it.each(["MMM-Test/test.njk", "MMM-Test/translations/en.json"])("serves %s of a module kept in the folder", async (name) => {
		const res = await fetch(`${baseUrl}/${name}`);
		expect(res.status).toBe(200);
	});

	it.each(["config.js", "custom.css", "logo.PNG", "config.js?v=1"])("serves %s", async (name) => {
		const res = await fetch(`${baseUrl}/${name}`);
		expect(res.status).toBe(200);
	});
});
