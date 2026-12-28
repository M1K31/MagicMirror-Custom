const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|::1|\[::1\])$/i;

/**
 * Address to give the Hub when the default one, this computer's network address, would not work.
 *
 * A mirror which only answers on this computer refuses connections to the network address, so the
 * Hub would mark it unhealthy and then drop it.
 * @param {string} address - address the mirror listens on
 * @param {string} registryUrl - URL of the Hub
 * @returns {string|null} address to register, or null to keep the default
 */
function getHubAddress (address, registryUrl) {

	if (!LOOPBACK.test(address || "")) return null;
	try {

		// For a Hub on another computer, "127.0.0.1" would be that computer.
		if (!LOOPBACK.test(new URL(registryUrl).hostname)) return null;
	} catch {

		return null;
	}
	return address === "::1"
        ? "[::1]"
        : address;

}

module.exports = { getHubAddress };
