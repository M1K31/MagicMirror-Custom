const path = require("node:path");
const express = require("express");

// What a browser can use directly from the config folder: scripts, styles, images and fonts.
const BROWSER_FILE_TYPES = new Set([
	".js", ".mjs", ".css", ".map",
	".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".avif", ".ico",
	".woff", ".woff2", ".ttf", ".otf"
]);

/**
 * Tells whether a request below /config may be served.
 * @param {string} folder - absolute path of the config folder
 * @param {string} requestPath - undecoded request path relative to /config
 * @returns {boolean} true if the file is meant for the browser
 */
function isBrowserFile (folder, requestPath) {
	let file;
	try {
		// Judge the file which would be opened: "/module/../secrets.json" is secrets.json.
		file = path.relative(folder, path.resolve(folder, `./${decodeURIComponent(requestPath)}`));
	} catch {
		return false;
	}
	// Subfolders hold modules (see MM_MODULES_DIR), which load templates and translations too.
	return file.includes(path.sep) || BROWSER_FILE_TYPES.has(path.extname(file).toLowerCase());
}

/**
 * Serves config.js and the other files a browser loads from the config folder.
 *
 * The same folder holds secrets.json, users.json and other saved data, so any
 * file directly in it which is not a known browser file type is answered with
 * 404. New data files are therefore private without having to be listed here.
 * @param {object} app - the express app
 * @param {string} folder - absolute path of the config folder
 */
function serveConfigFolder (app, folder) {
	const root = path.resolve(folder);
	const serveFile = express.static(root);

	app.use("/config", (req, res, next) => {
		// the folder itself is answered by getConfig
		if (req.path === "/") return next();
		if (!isBrowserFile(root, req.path)) return res.sendStatus(404);
		return serveFile(req, res, next);
	});
}

module.exports = { serveConfigFolder };
