const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const express = require("express");
const { getDataDir, resolveDataPath, resolveReadPath, getConfigFile, serveDataFiles } = require("../../../js/data_paths");

const rootPath = path.resolve(__dirname, "../../..");
const installPath = path.join(rootPath, "config", "packages.json");

describe("data_paths", () => {
	const savedEnv = { ...process.env };
	let tmp;
	let dataDir;

	beforeEach(() => {
		delete process.env.MM_DATA_DIR;
		delete process.env.MM_CONFIG_FILE;
		delete global.configuration_file;
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mm-data-"));
		dataDir = path.join(tmp, ".hidden", "data");
	});

	afterEach(() => {
		process.env = { ...savedEnv };
		delete global.configuration_file;
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	describe("without MM_DATA_DIR", () => {
		it("returns the given paths unchanged and creates nothing", () => {
			const spy = jest.spyOn(fs, "mkdirSync");

			expect(getDataDir()).toBeNull();
			expect(resolveDataPath("js/positions.js", "state/positions.js")).toBe("js/positions.js");
			expect(resolveDataPath(installPath, "config/packages.json")).toBe(installPath);
			expect(resolveReadPath(installPath, "config/packages.json")).toBe(installPath);
			expect(getConfigFile()).toBe(path.join(rootPath, "config", "config.js"));
			expect(spy).not.toHaveBeenCalled();
			spy.mockRestore();
		});

		it("honors MM_CONFIG_FILE", () => {
			process.env.MM_CONFIG_FILE = "config/other.js";

			expect(getConfigFile()).toBe(path.resolve("config/other.js"));
		});

		it("adds no routes", () => {
			const app = { get: jest.fn() };
			serveDataFiles(app);

			expect(app.get).not.toHaveBeenCalled();
		});
	});

	describe("with MM_DATA_DIR", () => {
		beforeEach(() => {
			process.env.MM_DATA_DIR = dataDir;
		});

		it("resolves writes inside the data folder", () => {
			const file = resolveDataPath(installPath, "config/users.json");

			expect(file).toBe(path.join(dataDir, "config", "users.json"));
			expect(fs.existsSync(path.dirname(file))).toBe(true);
		});

		it("keeps folders holding secrets private", () => {
			fs.mkdirSync(path.join(dataDir, "config"), { recursive: true, mode: 0o755 });
			const config = resolveDataPath(installPath, "config/secrets.json");
			const token = resolveDataPath(installPath, "tokens/music/.spotify_tokens.encrypted");

			for (const folder of [path.dirname(config), path.dirname(token), path.join(dataDir, "tokens")]) {
				expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
			}
		});

		it("reads the shipped copy until the data copy exists", () => {
			expect(resolveReadPath(installPath, "config/packages.json")).toBe(installPath);

			const written = resolveDataPath(installPath, "config/packages.json");
			fs.writeFileSync(written, "{}");

			expect(resolveReadPath(installPath, "config/packages.json")).toBe(written);
		});

		it("defaults the configuration file to the data folder", () => {
			expect(getConfigFile()).toBe(path.join(dataDir, "config", "config.js"));
		});

		it("prefers MM_CONFIG_FILE over the data folder", () => {
			process.env.MM_CONFIG_FILE = path.join(tmp, "custom.js");

			expect(getConfigFile()).toBe(path.join(tmp, "custom.js"));
		});

		it("serves the configuration and module positions from a hidden data folder", async () => {
			fs.writeFileSync(resolveDataPath(installPath, "config/config.js"), "// data config");
			const app = express();
			serveDataFiles(app);
			const server = app.listen(0, "127.0.0.1");
			await new Promise((resolve) => server.once("listening", resolve));
			const base = `http://127.0.0.1:${server.address().port}`;

			const config = await fetch(`${base}/config/config.js`);
			await expect(config.text()).resolves.toBe("// data config");

			// no data copy yet, so the shipped positions are sent
			const shipped = await fetch(`${base}/js/positions.js`);
			await expect(shipped.text()).resolves.toBe(fs.readFileSync(path.join(rootPath, "js", "positions.js"), "utf8"));

			fs.writeFileSync(resolveDataPath("js/positions.js", "state/positions.js"), "// data positions");
			const written = await fetch(`${base}/js/positions.js`);
			await expect(written.text()).resolves.toBe("// data positions");

			await new Promise((resolve) => server.close(resolve));
		});
	});
});
