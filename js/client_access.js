const ipfilter = require("express-ipfilter").IpFilter;

/**
 * Checks if a web page may use this mirror.
 * @param {object} config - the mirror's configuration
 * @param {number|string} port - port the mirror listens on
 * @param {string} [origin] - the page's Origin header; other programs and some requests of the mirror's own page send none
 * @returns {boolean} true for the mirror's own page, the origins in config.corsOrigins, and requests without an origin
 */
function isOriginAllowed(config, port, origin) {
  if (!origin) return true;

  const hosts = ["localhost", "127.0.0.1"];
  // 0.0.0.0 stands for every address of this computer, so no page is loaded from it.
  if (config.address && config.address !== "0.0.0.0")
    hosts.push(config.address);

  const allowed = hosts.flatMap((host) => [
    `http://${host}:${port}`,
    `https://${host}:${port}`
  ]);
  if (Array.isArray(config.corsOrigins)) allowed.push(...config.corsOrigins);
  return allowed.includes(origin);
}

/**
 * Checks if a request may open a Socket.IO connection, apart from the client's address.
 * Browsers leave out the Origin header when a page loads something as a script or an image, so a
 * missing one is not enough to tell the mirror's own page from another site.
 * @param {object} config - the mirror's configuration
 * @param {number|string} port - port the mirror listens on
 * @param {object} req - the request
 * @returns {boolean} true if the connection may be opened
 */
function isSocketRequestAllowed(config, port, req) {
  const { origin, "sec-fetch-site": site } = req.headers;
  if (origin) return isOriginAllowed(config, port, origin);

  // "j" asks for an answer which runs as a script. The mirror's page never does.
  if (new URL(req.url, "http://localhost").searchParams.has("j")) return false;
  return site !== "cross-site" && site !== "same-site";
}

/**
 * Checks a client's address against config.ipWhitelist. An empty list allows every address.
 * @param {object} config - the mirror's configuration
 * @param {object} req - the request
 * @param {(error?: Error) => void} callback - gets an error if the address is not allowed
 */
function checkClientAddress(config, req, callback) {
  const mode = config.ipWhitelist.length === 0 ? "deny" : "allow";
  ipfilter(config.ipWhitelist, { mode, log: false })(req, null, callback);
}

module.exports = {
  checkClientAddress,
  isOriginAllowed,
  isSocketRequestAllowed
};
