/**
 * Reads and changes config/secrets.json: saved services, the AI module's API keys and HomeKit
 * pairings. Several modules and the API share this file, so none of them keeps its own copy.
 */
const fs = require("node:fs").promises;
const path = require("node:path");
const { resolveDataPath } = require("./data_paths");

let lastChange = Promise.resolve();

/**
 * @returns {string} path of the file, inside MM_DATA_DIR if that is set
 */
function getSecretsPath () {
	return resolveDataPath(path.join(__dirname, "..", "config", "secrets.json"), path.join("config", "secrets.json"));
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

		// The file may be a link to another place.
		const file = await fs.realpath(getSecretsPath()).catch(getSecretsPath);
		const temporaryFile = `${file}.tmp`;
		await fs.writeFile(temporaryFile, JSON.stringify(secrets, null, 2), { mode: 0o600 });
		await fs.rename(temporaryFile, file);
		return secrets;
	};
	const result = lastChange.then(run);
	lastChange = result.catch(() => {});
	return result;
}

module.exports = { readSecrets, changeSecrets };
