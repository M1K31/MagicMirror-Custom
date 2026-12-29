/**
 * Reads and changes config/secrets.json: saved services, the AI module's API keys and HomeKit
 * pairings. Several modules and the API share this file, so none of them keeps its own copy.
 */
const fs = require("node:fs").promises;
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { resolveDataPath } = require("./data_paths");

let lastChange = Promise.resolve();

/**
 * @returns {string} path of the file, inside MM_DATA_DIR if that is set
 */
function getSecretsPath () {
	return resolveDataPath(path.join(__dirname, "..", "config", "secrets.json"), path.join("config", "secrets.json"));
}

/**
 * Find the file a link leads to, even if there is no such file yet.
 * @param {string} file - path of a file or a link
 * @returns {Promise<string>} path of the file itself
 */
async function followLinks (file) {
	try {
		return await fs.realpath(file);
	} catch {
		const target = await fs.readlink(file).catch(() => null);
		return target === null ? file : followLinks(path.resolve(path.dirname(file), target));
	}
}

/**
 * Read the file as it is now.
 * @returns {Promise<object>} the saved values, empty if there is no file yet
 */
async function readSecrets () {
	let text;
	try {
		text = await fs.readFile(getSecretsPath(), "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return {};
		throw new Error(`config/secrets.json could not be read (${error.code})`);
	}

	let secrets = null;
	try {
		secrets = JSON.parse(text);
	} catch {
		// The parser's message can quote a key, so it is not passed on.
	}
	if (!secrets || typeof secrets !== "object" || Array.isArray(secrets)) {
		throw new Error("config/secrets.json is not valid JSON. Correct it or remove it");
	}
	return secrets;
}

/**
 * Change the file. Changes run one after the other, each on the latest values, and a file which
 * cannot be read is left as it is.
 * @param {(secrets: object) => void} change - changes the values; nothing is saved if it throws
 * @returns {Promise<object>} the saved values
 */
function changeSecrets (change) {
	const run = async () => {
		const secrets = await readSecrets();
		change(secrets);

		const file = await followLinks(getSecretsPath());
		// The mode only counts for a new file, so an existing one is never used.
		const temporaryFile = `${file}.${randomUUID()}.tmp`;
		try {
			await fs.writeFile(temporaryFile, JSON.stringify(secrets, null, 2), { mode: 0o600, flag: "wx" });
			await fs.rename(temporaryFile, file);
		} catch (error) {
			await fs.rm(temporaryFile, { force: true }).catch(() => {});
			throw error;
		}
		return secrets;
	};
	const result = lastChange.then(run);
	lastChange = result.catch(() => {});
	return result;
}

module.exports = { readSecrets, changeSecrets };
