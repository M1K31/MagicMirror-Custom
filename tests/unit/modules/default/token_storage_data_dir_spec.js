const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// used by the fitness module but not listed in package.json
jest.mock("fast-xml-parser", () => ({ XMLParser: class {} }), { virtual: true });

const load = (name) => require(`../../../../modules/default/${name}/node_helper`);

describe("token storage with an unusable MM_DATA_DIR", () => {
	const savedDataDir = process.env.MM_DATA_DIR;
	let tmp;

	beforeAll(() => {
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mm-tokens-"));
		// a file where the data folder should be, so no folder can be created
		fs.writeFileSync(path.join(tmp, "not-a-folder"), "");
		process.env.MM_DATA_DIR = path.join(tmp, "not-a-folder");
	});

	afterAll(() => {
		if (savedDataDir === undefined) delete process.env.MM_DATA_DIR;
		else process.env.MM_DATA_DIR = savedDataDir;
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	it.each(["music", "packages", "smarthome"])("%s does not throw from loadTokens or saveTokens", (name) => {
		const helper = load(name).prototype;

		expect(helper.loadTokens.call({ name }, "provider")).toEqual({});
		expect(() => helper.saveTokens.call({ name }, "provider", {})).not.toThrow();
	});

	it("fitness does not throw from loadSavedConfig or saveConfig", () => {
		const helper = load("fitness").prototype;

		expect(helper.loadSavedConfig.call({}, "provider")).toEqual({});
		expect(() => helper.saveConfig.call({}, "provider", {})).not.toThrow();
	});
});
