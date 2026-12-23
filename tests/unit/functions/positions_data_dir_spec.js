const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("module positions with an unusable MM_DATA_DIR", () => {
	const savedDataDir = process.env.MM_DATA_DIR;
	let tmp;

	afterEach(() => {
		if (savedDataDir === undefined) delete process.env.MM_DATA_DIR;
		else process.env.MM_DATA_DIR = savedDataDir;
		fs.rmSync(tmp, { recursive: true, force: true });
		jest.restoreAllMocks();
	});

	it("names the file in the data folder", () => {
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mm-positions-"));
		const notAFolder = path.join(tmp, "not-a-folder");
		fs.writeFileSync(notAFolder, "");
		process.env.MM_DATA_DIR = notAFolder;
		const Log = require("../../../js/logger");
		const spy = jest.spyOn(Log, "error").mockImplementation(() => {});

		require("../../../js/utils").getModulePositions();

		expect(spy).toHaveBeenCalledWith(expect.stringContaining(`unable to write ${notAFolder}/state/positions.js`));
	});
});
