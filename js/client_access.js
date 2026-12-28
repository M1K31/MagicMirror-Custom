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
 * Checks a client's address against config.ipWhitelist. An empty list allows every address.
 * @param {object} config - the mirror's configuration
 * @param {object} req - the request
 * @param {(error?: Error) => void} callback - gets an error if the address is not allowed
 */
function checkClientAddress(config, req, callback) {
  const mode = config.ipWhitelist.length === 0 ? "deny" : "allow";
  ipfilter(config.ipWhitelist, { mode, log: false })(req, null, callback);
}

module.exports = { checkClientAddress, isOriginAllowed };
