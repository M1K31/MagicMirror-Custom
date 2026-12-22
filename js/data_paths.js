/**
 * Locations of the files MagicMirror writes at runtime.
 *
 * When the MM_DATA_DIR environment variable is set, runtime data is kept inside
 * that folder so the install folder can be read-only. When it is not set, every
 * caller gets back the path it already used.
 *
 * Layout inside MM_DATA_DIR:
 *   config/  configuration, users, secrets and API token
 *   tokens/  encrypted provider tokens, one folder per module
 *   state/   runtime state which holds no secrets
 *   logs/    log file written by start-mirror.sh
 */
const fs = require("node:fs");
const path = require("node:path");

const rootPath = path.resolve(__dirname, "..");

// Folders holding secrets, readable by the owner only.
const PRIVATE_FOLDERS = ["config", "tokens"];

/**
 * @returns {string|null} absolute path of MM_DATA_DIR, or null if it is not set
 */
function getDataDir () {
	return process.env.MM_DATA_DIR ? path.resolve(process.env.MM_DATA_DIR) : null;
}

/**
 * Creates the parent folder of a file inside the data folder.
 * @param {string} dataDir - the data folder
 * @param {string} relativePath - file path relative to the data folder
 */
function ensureParentFolder (dataDir, relativePath) {
	const folder = path.dirname(path.join(dataDir, relativePath));
	const topFolder = relativePath.split(/[\\/]/)[0];
	const isPrivate = PRIVATE_FOLDERS.includes(topFolder);

	fs.mkdirSync(folder, { recursive: true, mode: isPrivate ? 0o700 : 0o755 });
	if (isPrivate) {
		// mkdir leaves the mode of an existing folder alone
		fs.chmodSync(path.join(dataDir, topFolder), 0o700);
		fs.chmodSync(folder, 0o700);
	}
}

/**
 * Path to use for writing (and reading back) a runtime file.
 * @param {string} installPath - path used when MM_DATA_DIR is not set
 * @param {string} relativePath - file path inside MM_DATA_DIR
 * @returns {string} the path to use
 */
function resolveDataPath (installPath, relativePath) {
	const dataDir = getDataDir();
	if (!dataDir) return installPath;

	ensureParentFolder(dataDir, relativePath);
	return path.join(dataDir, relativePath);
}

/**
 * Path to read a file which also ships with a default copy.
 * @param {string} installPath - the shipped copy
 * @param {string} relativePath - file path inside MM_DATA_DIR
 * @returns {string} the copy in MM_DATA_DIR if there is one, else the shipped copy
 */
function resolveReadPath (installPath, relativePath) {
	const dataDir = getDataDir();
	if (!dataDir) return installPath;

	const dataPath = path.join(dataDir, relativePath);
	return fs.existsSync(dataPath) ? dataPath : installPath;
}

/**
 * Path of the configuration file: MM_CONFIG_FILE, else config/config.js inside
 * MM_DATA_DIR, else config/config.js inside the install folder.
 * @returns {string} absolute path of the configuration file
 */
function getConfigFile () {
	// set by js/app.js to the file it loads
	const configured = global.configuration_file || process.env.MM_CONFIG_FILE;
	if (configured) return path.resolve(configured);

	return path.resolve(resolveDataPath(path.join(rootPath, "config", "config.js"), path.join("config", "config.js")));
}

/**
 * With MM_DATA_DIR set, serves the files the browser loads by URL but which are
 * kept outside the install folder. Must be registered before the static folders.
 * @param {object} app - the express app
 */
function serveDataFiles (app) {
	if (!getDataDir()) return;

	const send = (res, file) => {
		// the data folder may sit below a hidden folder such as ~/.magicmirror
		res.sendFile(path.basename(file), { root: path.dirname(file), dotfiles: "allow" }, (error) => {
			if (error && !res.headersSent) res.sendStatus(404);
		});
	};

	app.get("/config/config.js", (req, res) => send(res, getConfigFile()));
	app.get("/js/positions.js", (req, res) => send(res, resolveReadPath(path.join(rootPath, "js", "positions.js"), path.join("state", "positions.js"))));
}

module.exports = {
	serveDataFiles,
	getDataDir,
	resolveDataPath,
	resolveReadPath,
	getConfigFile
};
