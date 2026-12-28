/**
 * Ecosystem Module - Node Helper
 *
 * Copyright (c) 2025 Mikel Smart
 * This file is part of MagicMirror-Custom.
 *
 * Handles backend operations for ecosystem integration:
 * - Network discovery of companion apps
 * - Cross-app API communication
 * - User and integration synchronization
 * - Notification relay
 */

const NodeHelper = require("node_helper");
const Log = require("logger");
const os = require("os");
const fs = require("fs").promises;
const path = require("path");
const { resolveDataPath, getConfigFile } = require("data_paths");

const SIBLING_CLIENT = path.resolve(__dirname, "..", "..", "..", "..", "appEcosystem", "ecosystem_client_js");

/**
 * Pick the ecosystem client to use. The installed npm package wins when it is
 * complete. A package that loads but has no HubClient (the 0.1.0 release) is
 * NOT good enough on its own: without a hub client the helper cannot read
 * policy, broadcast a freeze or fetch notifications — so a sibling appEcosystem
 * checkout is tried before settling for it.
 * @param {(id: string) => object} [requireFn] module loader (injectable for tests)
 * @returns {{EcosystemClient: Function|null, HubClient: Function|null, source: string}}
 */
function loadEcosystemClient (requireFn = require) {
	let installed = null;
	try {
		installed = requireFn("@smartindustriesllc/ecosystem-client");
		if (installed && typeof installed.HubClient === "function") {
			return { EcosystemClient: installed.EcosystemClient || null, HubClient: installed.HubClient, source: "installed" };
		}
	} catch {
		installed = null;
	}
	try {
		const sibling = requireFn(SIBLING_CLIENT);
		if (sibling && typeof sibling.HubClient === "function") {
			return { EcosystemClient: sibling.EcosystemClient || null, HubClient: sibling.HubClient, source: "sibling" };
		}
	} catch {
		// no sibling checkout
	}
	if (installed && installed.EcosystemClient) {
		return { EcosystemClient: installed.EcosystemClient, HubClient: null, source: "installed-without-hub" };
	}
	return { EcosystemClient: null, HubClient: null, source: "none" };
}

const { EcosystemClient, HubClient, source: CLIENT_SOURCE } = loadEcosystemClient();

function buildMagicMirrorCapabilities() {
	return [
		{
			capability: "display.show_alert",
			version: 1,
			description: "Render a glanceable Apple HIG ambient alert card on the MagicMirror wall display.",
			action_class: "observe",
			required_grant: "display:show_alert",
			timeout_seconds: 15,
			cancellable: true,
			idempotent: true,
			offline_behavior: "run_local"
		},
		{
			capability: "notify.deliver.magicmirror_mobile",
			version: 1,
			description: "Federated alert feed for SwiftUI iOS and Jetpack Compose Android MagicMirrorRemote companion apps.",
			action_class: "observe",
			required_grant: "notify:deliver",
			timeout_seconds: 15,
			cancellable: false,
			idempotent: true,
			offline_behavior: "queue_until_online"
		},
		{
			capability: "ecosystem.freeze",
			version: 1,
			description: "Emergency wall-display freeze request halting mutating automations across the ecosystem.",
			action_class: "contain",
			required_grant: "freeze.request",
			timeout_seconds: 10,
			cancellable: false,
			idempotent: true,
			offline_behavior: "freeze_local_and_queue_notice"
		}
	];
}

/**
 * Checks an app from the page's list before the mirror looks for it. The port and the path become
 * part of a URL, so they must not be able to change its address.
 * @param {object} app - app settings sent by the page
 * @param {string|undefined} host - the app's address in config.js, the only one which is used
 * @returns {object|null} the app to look for, or null
 */
function checkAppSettings (app, host) {
	const apiPrefix = app?.apiPrefix ?? "";
	const ports = [app?.defaultPort, ...(app?.alternativePorts || [])].map(Number).filter((port) => Number.isInteger(port) && port > 0 && port < 65536);
	if (!/^(\/[\w.~-]+)*\/?$/.test(apiPrefix) || (!host && ports.length === 0)) return null;

	return { ...app, host, apiPrefix, defaultPort: ports[0], alternativePorts: ports.slice(1) };
}

/**
 * Leaves out the token of a companion app, which the page does not need.
 * @param {object} app - a found or connected app
 * @returns {object} the app, with "paired" telling if there is a token
 */
function withoutToken ({ token, ...app }) {
	return { ...app, paired: Boolean(token) };
}

module.exports = NodeHelper.create({
	/**
	 * Start the node helper
	 */
	start: function () {
		Log.log(`[${this.name}] Node helper starting...`);

		this.configPath = path.join(__dirname, "..", "..", "..", "config");
		this.ecosystemPath = resolveDataPath(path.join(this.configPath, "ecosystem.json"), "config/ecosystem.json");
		this.connectedApps = {};
		// Apps approved in Settings. Only these get the mirror's API token, at the address approved.
		this.approvedApps = {};
		this.discoveredApps = {};
		this._hubClient = null;
		this._localFrozen = false;
		this._localFreezeInfo = null;
		this._freezeSeq = 0;              // monotonic; bumped on each freeze request
		this._freezeRestoreDone = false; // set once the persisted freeze is loaded
		this._freezeWriteChain = Promise.resolve();
		this.freezeStatePath = resolveDataPath(path.join(this.configPath, "ecosystem-freeze.json"), "config/ecosystem-freeze.json");

		if (!HubClient) {
			// Say so: without it the display shows local state only and every
			// freeze is local-only.
			Log.warn(`[${this.name}] No HubClient available (client: ${CLIENT_SOURCE}); install @smartindustriesllc/ecosystem-client >= 0.1.1 to join the hub`);
		}
		if (HubClient) {
			try {
				this._hubClient = new HubClient("magicmirror", {
					role: process.env.ECOSYSTEM_HUB_ROLE || "join",
					capabilities: buildMagicMirrorCapabilities()
				});
				this._hubClient.start().then((mode) => {
					Log.info(`[${this.name}] HubClient active in ${mode} mode`);
				}).catch((err) => {
					Log.debug(`[${this.name}] HubClient standalone fallback: ${err.message}`);
				});
			} catch (err) {
				Log.warn(`[${this.name}] Could not initialize HubClient: ${err.message}`);
			}
		}

		// Load saved ecosystem state
		this._statePromise = this.loadEcosystemState();
		// Restore a standalone freeze that was active before a restart (hub down),
		// so a safety Freeze is not silently dropped by a process restart. Policy
		// polls and freeze requests wait on this promise, so neither can run
		// against a half-loaded state.
		this._freezeRestorePromise = this._restoreFreezeState();
	},

	_persistFreezeState: async function () {
		// Serialize writes through a chain so a freeze and a later clear cannot
		// interleave, and write atomically (temp + rename) so a crash mid-write
		// cannot leave a truncated/invalid file that a later restart misreads.
		const run = async () => {
			try {
				if (this._localFrozen) {
					const tmp = `${this.freezeStatePath}.tmp`;
					await fs.writeFile(tmp, JSON.stringify({ frozen: true, info: this._localFreezeInfo, seq: this._freezeSeq, hub_acked: Boolean(this._freezeHubAcked) }, null, 2));
					await fs.rename(tmp, this.freezeStatePath);
				} else {
					await fs.unlink(this.freezeStatePath).catch(() => {});
				}
				this._freezeDurable = true;
			} catch (err) {
				// Not a debug detail: this freeze will not survive a restart
				// (e.g. a read-only config mount). Say so loudly and let the
				// display know via freeze_durable: false.
				this._freezeDurable = false;
				Log.error(`[${this.name}] Could not persist freeze state: ${err.message}`);
			}
		};
		this._freezeWriteChain = (this._freezeWriteChain || Promise.resolve()).then(run, run);
		return this._freezeWriteChain;
	},

	_restoreFreezeState: async function () {
		try {
			const saved = JSON.parse(await fs.readFile(this.freezeStatePath, "utf8"));
			// Apply the saved record only to a helper that has no freeze of its
			// own yet. A freeze requested in this process is newer than anything
			// on disk and must keep its own reason, timestamp and sequence.
			if (saved && saved.frozen && (this._freezeSeq || 0) === 0 && !this._localFrozen) {
				this._localFrozen = true;
				this._localFreezeInfo = saved.info || null;
				// Never 0: a restored freeze must count as "a freeze exists" for
				// the stale-poll guard, even if the file carried no sequence.
				this._freezeSeq = Math.max(typeof saved.seq === "number" ? saved.seq : 0, 1);
				// A record written before this field existed was never confirmed.
				this._setHubAcked(saved.hub_acked === true);
				Log.warn(`[${this.name}] Restored standalone Freeze from persisted state`);
			}
		} catch {
			// No persisted freeze state — normal.
		} finally {
			// Mark restore complete so an early policy poll does not clear a freeze
			// before it has been loaded from disk.
			this._freezeRestoreDone = true;
		}
	},

	stop: async function () {
		if (this._hubClient) {
			try {
				await this._hubClient.stop();
			} catch {
				// Best-effort withdrawal
			}
		}
		// Let a freeze that was just requested reach disk before the process
		// exits; otherwise a restart comes back unfrozen.
		await (this._freezeWriteChain || Promise.resolve());
	},

	/**
	 * Load ecosystem state from file
	 */
	loadEcosystemState: async function () {
		try {
			const data = await fs.readFile(this.ecosystemPath, "utf8");
			const state = JSON.parse(data);
			this.connectedApps = state.connectedApps || {};
			this.approvedApps = state.approvedApps || {};
			Log.info(`[${this.name}] Loaded ecosystem state: ${Object.keys(this.connectedApps).length} apps`);
		} catch {
			// File doesn't exist yet
			this.connectedApps = {};
		}
	},

	/**
	 * Save ecosystem state to file, one save after the other, so that the last one stays. The file
	 * holds the apps' tokens, so only this user can read it.
	 * @returns {Promise<boolean>} whether this state was saved; if not, discoverApps tries again
	 */
	saveEcosystemState: function () {
		const run = async () => {
			const temporaryPath = `${this.ecosystemPath}.tmp`;
			try {
				const state = {
					connectedApps: this.connectedApps,
					approvedApps: this.approvedApps,
					lastUpdated: new Date().toISOString()
				};
				await fs.writeFile(temporaryPath, JSON.stringify(state, null, 2), { mode: 0o600 });
				await fs.rename(temporaryPath, this.ecosystemPath);
				this._stateUnsaved = false;
			} catch (error) {
				this._stateUnsaved = true;
				Log.error(`[${this.name}] Failed to save ecosystem state: ${error.message}`);
			}
			return !this._stateUnsaved;
		};
		this._stateWriteChain = Promise.resolve(this._stateWriteChain).then(run);
		return this._stateWriteChain;
	},

	/**
	 * Handle socket notifications from frontend
	 */
	socketNotificationReceived: function (notification, payload) {
		switch (notification) {
			case "ECOSYSTEM_DISCOVER":
				this.discoverApps(payload.apps, payload.timeout);
				break;

			case "ECOSYSTEM_CONNECT":
				this.connectToApp(payload.appId, payload.host);
				break;

			case "ECOSYSTEM_APPROVE_APP":
				this.approveApp(payload.appId, payload.host);
				break;

			case "ECOSYSTEM_REMOVE_APP":
				this.removeApp(payload.appId);
				break;

			case "ECOSYSTEM_SYNC_USERS":
				this.syncUsers(payload.appId, payload.direction);
				break;

			case "ECOSYSTEM_SYNC_INTEGRATIONS":
				this.syncIntegrations(payload.appId, payload.direction);
				break;

			case "ECOSYSTEM_RELAY_NOTIFICATION":
				this.relayNotification(payload.notification, payload.targets, payload.methods);
				break;

			case "ECOSYSTEM_PUBLISH_NOTIFICATION":
				this.publishHubNotification(payload);
				break;

			case "ECOSYSTEM_FETCH_NOTIFICATIONS":
				this.fetchHubNotifications(payload || {});
				break;

			case "ECOSYSTEM_RESOLVE_CAPABILITY":
				this.resolveHubCapability(payload?.capability);
				break;

			case "ECOSYSTEM_GET_STATUS":
				// The saved apps may still be loading.
				Promise.resolve(this._statePromise).then(() => this.sendStatus());
				break;

			// Both return their promise so a caller can wait for the state to be
			// persisted and reported; each handles its own errors.
			case "ECOSYSTEM_GET_POLICY_STATE":
				return this.fetchPolicyState();

			case "ECOSYSTEM_REQUEST_FREEZE":
				return this.requestFreeze(payload);

			// Strict privilege guard: unauthenticated wall display CANNOT resume, approve, deny, or disable restrictions
			case "ECOSYSTEM_POLICY_RESUME":
			case "ECOSYSTEM_POLICY_RESTRICTIONS_OFF":
			case "ECOSYSTEM_APPROVE":
			case "ECOSYSTEM_DENY":
				Log.warn(`[${this.name}] Security rejection: ${notification} forbidden on unauthenticated wall display`);
				this.sendSocketNotification("ECOSYSTEM_POLICY_FORBIDDEN", {
					action: notification,
					reason: "Privileged policy operations (resume, approve, deny, restrictions off) are forbidden from unauthenticated wall display"
				});
				break;
		}
	},

	/**
	 * Get local network addresses
	 */
	getLocalNetworkInfo: function () {
		const interfaces = os.networkInterfaces();
		const networks = [];

		for (const [name, addrs] of Object.entries(interfaces)) {
			for (const addr of addrs) {
				if (addr.family === "IPv4" && !addr.internal) {
					// Extract network prefix (e.g., 192.168.1)
					const parts = addr.address.split(".");
					networks.push({
						interface: name,
						address: addr.address,
						prefix: `${parts[0]}.${parts[1]}.${parts[2]}`
					});
				}
			}
		}

		return networks;
	},

	/**
	 * Connections the mirror may use. One saved before apps had to be approved, or at another address
	 * than the approved one, is kept but not used until the app is approved.
	 * @returns {object} connected apps by their id
	 */
	getApprovedConnections: function () {
		const usable = Object.entries(this.connectedApps).filter(([appId, app]) => {
			const approved = Object.hasOwn(this.approvedApps, appId) ? this.approvedApps[appId] : null;
			return approved?.host === app.host && approved?.apiPrefix === app.apiPrefix;
		});
		return Object.assign(Object.create(null), Object.fromEntries(usable));
	},

	/**
	 * Address of an app in the ecosystem module's settings in config.js
	 * @param {string} appId - the app
	 * @returns {string|undefined} the address, if there is one
	 */
	getConfiguredHost: function (appId) {
		try {
			const { modules } = require(getConfigFile());
			for (const { module, config } of modules) {
				if (module === "ecosystem" && config?.apps && Object.hasOwn(config.apps, appId)) return config.apps[appId].host;
			}
		} catch (error) {
			Log.debug(`[${this.name}] No app addresses from the configuration: ${error.message}`);
		}
		return undefined;
	},

	/**
	 * Discover companion apps on the network
	 */
	discoverApps: async function (requestedApps, timeout = 5000) {
		// A change which could not be saved earlier.
		if (this._stateUnsaved) await this.saveEcosystemState();

		const appConfigs = {};
		for (const [appId, app] of Object.entries(requestedApps || {})) {
			const checked = checkAppSettings(app, this.getConfiguredHost(appId));
			if (checked) appConfigs[appId] = checked;
			else Log.warn(`[${this.name}] Skipped ${appId}: its port or apiPrefix is not valid`);
		}
		const networks = this.getLocalNetworkInfo();
		const discovered = {};

		Log.info(`[${this.name}] Starting discovery on ${networks.length} network(s)...`);

		// Method 0: Ecosystem client discovery (preferred)
		if (EcosystemClient) {
			try {
				if (!this._ecoClient) {
					this._ecoClient = new EcosystemClient({
						serviceName: "magicmirror",
						servicePort: parseInt(process.env.MM_PORT || "8080"),
						healthEndpoint: "/api/v1/health",
					});
					await this._ecoClient.start();
				}
				for (const [appId, appConfig] of Object.entries(appConfigs)) {
					const peer = await this._ecoClient.discover(appId);
					if (peer) {
						discovered[appId] = {
							...appConfig,
							host: peer.baseUrl,
							apiPrefix: appConfig.apiPrefix || "/api",
							discoveredAt: new Date().toISOString(),
							discoveryMethod: "ecosystem",
						};
						Log.info(`[${this.name}] Found ${appId} via ecosystem client: ${peer.baseUrl}`);
					}
				}
				if (Object.keys(discovered).length > 0) {
					// Skip manual scanning if ecosystem found apps
					this.discoveredApps = discovered;
					this.sendFoundApps();
					return;
				}
			} catch (e) {
				Log.debug(`[${this.name}] Ecosystem client discovery failed: ${e.message}`);
			}
		}

		// Fall through to legacy discovery methods
		for (const [appId, appConfig] of Object.entries(appConfigs)) {
			// Try common discovery methods
			const found = await this.findApp(appId, appConfig, networks, timeout);
			if (found) {
				discovered[appId] = found;
			}
		}

		// Also check saved connections
		for (const [appId, appInfo] of Object.entries(this.getApprovedConnections())) {
			if (!discovered[appId]) {
				// Check if still reachable
				const reachable = await this.checkAppReachable(appInfo.host, appInfo.apiPrefix);
				if (reachable) {
					discovered[appId] = appInfo;
				}
			}
		}

		this.discoveredApps = discovered;
		this.sendFoundApps();
	},

	/**
	 * Tell the page which apps were found
	 */
	sendFoundApps: function () {
		const apps = Object.entries(this.discoveredApps).map(([appId, app]) => [appId, withoutToken(app)]);
		this.sendSocketNotification("ECOSYSTEM_APPS_FOUND", { apps: Object.fromEntries(apps) });
	},

	/**
	 * Find a specific app on the network
	 */
	findApp: async function (appId, appConfig, networks, timeout) {
		// Method 0: Use explicit host if configured (skip discovery)
		if (appConfig.host) {
			const explicitResult = await this.checkAppReachable(
				appConfig.host,
				appConfig.apiPrefix,
				timeout
			);
			if (explicitResult) {
				return {
					...appConfig,
					host: appConfig.host,
					discoveredAt: new Date().toISOString(),
					discoveryMethod: "explicit"
				};
			}
			Log.warn(`[${this.name}] Explicit host ${appConfig.host} not reachable`);
		}

		// Build list of ports to scan
		const portsToScan = [appConfig.defaultPort];
		if (appConfig.alternativePorts) {
			portsToScan.push(...appConfig.alternativePorts);
		}

		// Method 1: Check localhost first (all ports)
		for (const port of portsToScan) {
			const localhostResult = await this.checkAppReachable(
				`http://localhost:${port}`,
				appConfig.apiPrefix,
				timeout
			);
			if (localhostResult) {
				return {
					...appConfig,
					host: `http://localhost:${port}`,
					discoveredAt: new Date().toISOString(),
					discoveryMethod: "localhost"
				};
			}
		}

		// Method 2: Check common local addresses (all ports)
		for (const network of networks) {
			for (const port of portsToScan) {
				const hostResult = await this.checkAppReachable(
					`http://${network.address}:${port}`,
					appConfig.apiPrefix,
					timeout
				);
				if (hostResult) {
					return {
						...appConfig,
						host: `http://${network.address}:${port}`,
						discoveredAt: new Date().toISOString(),
						discoveryMethod: "network-scan"
					};
				}
			}
		}

		// Method 3: mDNS/Bonjour (if available)
		// This would use the mdns or bonjour npm packages
		// For now, we rely on explicit configuration

		return null;
	},

	/**
	 * Check if an app is reachable
	 */
	checkAppReachable: async function (host, apiPrefix, timeout = 3000) {
		try {
			const controller = new AbortController();
			const timeoutId = setTimeout(() => controller.abort(), timeout);

			const response = await fetch(`${host}${apiPrefix}/`, {
				signal: controller.signal,
				headers: { Accept: "application/json" }
			});

			clearTimeout(timeoutId);

			if (response.ok) {
				const data = await response.json().catch(() => ({}));
				return {
					version: data.version,
					capabilities: data.capabilities || {},
					name: data.name || data.app_name
				};
			}
		} catch {
			// Not reachable
		}
		return null;
	},

	/**
	 * Approve an app which was found, and connect to it
	 * @param {string} appId - the app
	 * @param {string} host - the address shown when it was approved
	 */
	approveApp: async function (appId, host) {
		const app = Object.hasOwn(this.discoveredApps, appId) ? this.discoveredApps[appId] : null;
		if (!app || app.host !== host) {
			this.sendSocketNotification("ECOSYSTEM_ERROR", {
				message: "This app is no longer at that address. Check the list and try again."
			});
			this.sendFoundApps();
			return;
		}

		this.approvedApps[appId] = {
			name: app.name,
			host: app.host,
			apiPrefix: app.apiPrefix,
			approvedAt: new Date().toISOString()
		};
		Log.info(`[${this.name}] ${appId} was approved at ${app.host}`);
		if (!(await this.saveEcosystemState())) {
			this.sendSocketNotification("ECOSYSTEM_ERROR", {
				message: "The approval could not be saved. If the mirror restarts now, approve the app again."
			});
		}
		await this.connectToApp(appId, app.host);
		this.sendStatus();
	},

	/**
	 * Withdraw an app's approval and disconnect it
	 * @param {string} appId - the app
	 */
	removeApp: async function (appId) {
		delete this.approvedApps[appId];
		delete this.connectedApps[appId];
		Log.info(`[${this.name}] ${appId} was removed`);
		if (!(await this.saveEcosystemState())) {
			this.sendSocketNotification("ECOSYSTEM_ERROR", {
				message: "The removal could not be saved. If the mirror restarts now, the app is approved again. Check that the config folder can be written to."
			});
		}
		this.sendStatus();
	},

	/**
	 * Connect to a companion app which was approved at this address
	 */
	connectToApp: async function (appId, host) {
		const approved = Object.hasOwn(this.approvedApps, appId) ? this.approvedApps[appId] : null;
		if (!approved || approved.host !== host) {
			this.sendSocketNotification("ECOSYSTEM_ERROR", {
				message: "Approve this app in Settings, on the Ecosystem tab, before connecting to it."
			});
			return;
		}
		const { apiPrefix } = approved;

		try {
			// Get app info and capabilities
			const info = await this.checkAppReachable(host, apiPrefix);
			if (!info) {
				throw new Error("App not reachable");
			}
			// It may be removed or approved again at any time while this waits.
			const isStillApproved = () => this.approvedApps[appId] === approved;

			// Try to establish a connection token exchange
			const connectionResult = await this.exchangeTokens(host, apiPrefix, isStillApproved);
			if (!isStillApproved()) return;

			this.connectedApps[appId] = {
				host: host,
				apiPrefix: apiPrefix,
				...info,
				token: connectionResult?.token,
				connectedAt: new Date().toISOString()
			};

			await this.saveEcosystemState();
			if (!isStillApproved()) return;

			this.sendSocketNotification("ECOSYSTEM_APP_CONNECTED", {
				appId: appId,
				...withoutToken(this.connectedApps[appId])
			});
		} catch (error) {
			Log.error(`[${this.name}] Failed to connect to ${appId}: ${error.message}`);
			this.sendSocketNotification("ECOSYSTEM_ERROR", {
				message: `Failed to connect to ${appId}: ${error.message}`
			});
		}
	},

	/**
	 * Exchange authentication tokens with companion app
	 * @param {string} host - the approved address
	 * @param {string} apiPrefix - path of the app's API
	 * @param {() => boolean} isStillApproved - checked right before the token is sent
	 * @returns {Promise<object|null>} the app's answer, or null
	 */
	exchangeTokens: async function (host, apiPrefix, isStillApproved) {
		try {
			// Read our API token
			const tokenPath = resolveDataPath(path.join(this.configPath, ".api_token"), "config/.api_token");
			const tokenData = JSON.parse(await fs.readFile(tokenPath, "utf8"));

			if (!isStillApproved()) return null;

			// Request connection from companion app
			const response = await fetch(`${host}${apiPrefix}/ecosystem/connect`, {
				method: "POST",
				// The approval is for this address, not for one it points to.
				redirect: "error",
				headers: {
					"Content-Type": "application/json"
				},
				body: JSON.stringify({
					app: "magicmirror",
					version: "3.0.0",
					host: tokenData.host,
					token: tokenData.token,
					capabilities: ["notifications", "users", "integrations"]
				})
			});

			if (response.ok) {
				return await response.json();
			}
		} catch (error) {
			Log.warn(`[${this.name}] Token exchange failed: ${error.message}`);
		}
		return null;
	},

	/**
	 * Sync users with a companion app
	 */
	syncUsers: async function (appId, direction) {
		const app = this.getApprovedConnections()[appId];
		if (!app) {
			this.sendSocketNotification("ECOSYSTEM_ERROR", {
				message: `App ${appId} not connected`
			});
			return;
		}

		try {
			// Get our users
			const ourUsers = await this.getLocalUsers();

			// Get remote users
			const remoteUsers = await this.getRemoteUsers(app);

			let syncedCount = 0;

			if (direction === "bidirectional" || direction === "pull") {
				// Import users from remote app
				for (const user of remoteUsers) {
					if (!ourUsers.find((u) => u.email === user.email || u.username === user.username)) {
						await this.createLocalUser(user);
						syncedCount++;
					}
				}
			}

			if (direction === "bidirectional" || direction === "push") {
				// Export our users to remote app
				for (const user of ourUsers) {
					if (!remoteUsers.find((u) => u.email === user.email || u.username === user.username)) {
						await this.createRemoteUser(app, user);
						syncedCount++;
					}
				}
			}

			this.sendSocketNotification("ECOSYSTEM_USERS_SYNCED", {
				app: app.name || appId,
				count: syncedCount
			});
		} catch (error) {
			Log.error(`[${this.name}] User sync failed: ${error.message}`);
			this.sendSocketNotification("ECOSYSTEM_ERROR", {
				message: `User sync failed: ${error.message}`
			});
		}
	},

	/**
	 * Get local users
	 */
	getLocalUsers: async function () {
		try {
			const usersPath = resolveDataPath(path.join(this.configPath, "users.json"), "config/users.json");
			const data = await fs.readFile(usersPath, "utf8");
			return JSON.parse(data).users || [];
		} catch {
			return [];
		}
	},

	/**
	 * Get users from remote app
	 */
	getRemoteUsers: async function (app) {
		try {
			const headers = { "Content-Type": "application/json" };
			if (app.token) {
				headers["Authorization"] = `Bearer ${app.token}`;
			}

			const response = await fetch(`${app.host}${app.apiPrefix}/users/`, { headers });
			if (response.ok) {
				const data = await response.json();
				return data.users || [];
			}
		} catch (error) {
			Log.warn(`[${this.name}] Failed to get remote users: ${error.message}`);
		}
		return [];
	},

	/**
	 * Create a local user from remote data
	 */
	createLocalUser: async function (userData) {
		try {
			const usersPath = resolveDataPath(path.join(this.configPath, "users.json"), "config/users.json");
			let users = [];

			try {
				const data = await fs.readFile(usersPath, "utf8");
				users = JSON.parse(data).users || [];
			} catch {
				// File doesn't exist
			}

			users.push({
				...userData,
				syncedFrom: userData.source || "ecosystem",
				syncedAt: new Date().toISOString()
			});

			await fs.writeFile(usersPath, JSON.stringify({ users }, null, 2));
			return true;
		} catch (error) {
			Log.error(`[${this.name}] Failed to create local user: ${error.message}`);
			return false;
		}
	},

	/**
	 * Create a user on remote app
	 */
	createRemoteUser: async function (app, userData) {
		try {
			const headers = { "Content-Type": "application/json" };
			if (app.token) {
				headers["Authorization"] = `Bearer ${app.token}`;
			}

			const response = await fetch(`${app.host}${app.apiPrefix}/users/`, {
				method: "POST",
				headers,
				body: JSON.stringify({
					...userData,
					syncedFrom: "magicmirror"
				})
			});

			return response.ok;
		} catch (error) {
			Log.warn(`[${this.name}] Failed to create remote user: ${error.message}`);
			return false;
		}
	},

	/**
	 * Sync integrations with a companion app
	 */
	syncIntegrations: async function (appId, direction) {
		const app = this.getApprovedConnections()[appId];
		if (!app) {
			this.sendSocketNotification("ECOSYSTEM_ERROR", {
				message: `App ${appId} not connected`
			});
			return;
		}

		// View-only boundary: the wall display may pull integration settings but
		// must not push them into another app. Reject push/bidirectional so a
		// mutation cannot originate from the unauthenticated display.
		if (direction === "push" || direction === "bidirectional") {
			Log.warn(`[${this.name}] Security rejection: integration '${direction}' forbidden on view-only wall display`);
			this.sendSocketNotification("ECOSYSTEM_POLICY_FORBIDDEN", {
				action: "ECOSYSTEM_SYNC_INTEGRATIONS",
				reason: "Writing integration settings to another app is forbidden from the view-only wall display; only 'pull' is permitted"
			});
			return;
		}

		try {
			// Get our integrations
			const secretsPath = resolveDataPath(path.join(this.configPath, "secrets.json"), "config/secrets.json");
			let ourIntegrations = {};
			try {
				ourIntegrations = JSON.parse(await fs.readFile(secretsPath, "utf8"));
			} catch {
				// No secrets file
			}

			// Get remote integrations
			const headers = { "Content-Type": "application/json" };
			if (app.token) {
				headers["Authorization"] = `Bearer ${app.token}`;
			}

			let remoteIntegrations = {};
			try {
				const response = await fetch(`${app.host}${app.apiPrefix}/integrations/`, { headers });
				if (response.ok) {
					remoteIntegrations = await response.json();
				}
			} catch {
				// Can't get remote integrations
			}

			// Merge integrations
			const merged = {};
			const syncableServices = ["homeassistant", "homekit", "googlenest", "spotify", "openweathermap"];

			for (const service of syncableServices) {
				if (direction === "bidirectional" || direction === "pull") {
					if (remoteIntegrations[service] && !ourIntegrations[service]) {
						merged[service] = remoteIntegrations[service];
					}
				}
				if (ourIntegrations[service]) {
					merged[service] = ourIntegrations[service];
				}
			}

			// Save merged integrations locally
			await fs.writeFile(secretsPath, JSON.stringify(merged, null, 2));

			// Push to remote if needed
			if (direction === "bidirectional" || direction === "push") {
				try {
					await fetch(`${app.host}${app.apiPrefix}/integrations/sync`, {
						method: "POST",
						headers,
						body: JSON.stringify(merged)
					});
				} catch {
					// Remote sync may not be supported
				}
			}

			this.sendSocketNotification("ECOSYSTEM_INTEGRATIONS_SYNCED", {
				app: app.name || appId,
				services: Object.keys(merged)
			});
		} catch (error) {
			Log.error(`[${this.name}] Integration sync failed: ${error.message}`);
			this.sendSocketNotification("ECOSYSTEM_ERROR", {
				message: `Integration sync failed: ${error.message}`
			});
		}
	},

	/**
	 * Relay notification to companion apps
	 */
	relayNotification: async function (notification, targets, methods) {
		// Publish to the shared hub feed only when hub delivery is explicitly
		// requested. Previously any relay (even one meant only for OpenEye, or
		// with no targets) also broadcast its title/message to the hub.
		const hubRequested = methods?.hub?.enabled === true
			|| (Array.isArray(targets) && (targets.includes("hub") || targets.includes("ecosystem")));
		if (this._hubClient && notification && hubRequested) {
			try {
				const sev = notification.urgent ? "high" : (notification.severity || "medium");
				const type = String(notification.type || "notify.system").startsWith("notify.")
					? notification.type
					: "notify.system";
				await this._hubClient.notify(
					type,
					sev,
					notification.title || "MagicMirror Alert",
					notification.message || "",
					{
						dedupeKey: notification.dedupeKey || `magicmirror:${type}:${notification.title || "alert"}`
					}
				);
			} catch (err) {
				Log.debug(`[${this.name}] Hub notification publish skipped: ${err.message}`);
			}
		}

		for (const appId of targets || []) {
			const app = this.getApprovedConnections()[appId];
			if (!app) continue;

			// Check if OpenEye relay is enabled
			if (appId === "openeye" && methods?.openeye?.enabled) {
				await this.relayToOpenEye(app, notification);
			}
		}
	},

	publishHubNotification: async function (payload = {}) {
		if (!this._hubClient) {
			this.sendSocketNotification("ECOSYSTEM_NOTIFICATION_PUBLISHED", { status: "unavailable" });
			return;
		}
		try {
			const result = await this._hubClient.notify(
				payload.type || "notify.system",
				payload.severity || "medium",
				payload.title || "MagicMirror Alert",
				payload.body || "",
				{
					dedupeKey: payload.dedupeKey,
					privacy: payload.privacy || "redacted",
					ttl: payload.ttl || "24h",
					deepLink: payload.deepLink || null
				}
			);
			this.sendSocketNotification("ECOSYSTEM_NOTIFICATION_PUBLISHED", result);
		} catch (error) {
			this.sendSocketNotification("ECOSYSTEM_ERROR", {
				message: `Hub notification publish failed: ${error.message}`
			});
		}
	},

	fetchHubNotifications: async function (opts = {}) {
		if (!this._hubClient) {
			this.sendSocketNotification("ECOSYSTEM_NOTIFICATIONS_FEED", { notifications: [] });
			return;
		}
		try {
			const notifications = await this._hubClient.fetchRecentNotifications({
				limit: opts.limit || 25,
				minSeverity: opts.minSeverity
			});
			this.sendSocketNotification("ECOSYSTEM_NOTIFICATIONS_FEED", {
				notifications: Array.isArray(notifications) ? notifications : [],
				minSeverity: opts.minSeverity || null
			});
		} catch (err) {
			Log.debug(`[${this.name}] Could not fetch hub notifications: ${err.message}`);
			this.sendSocketNotification("ECOSYSTEM_NOTIFICATIONS_FEED", {
				notifications: [],
				minSeverity: opts.minSeverity || null
			});
		}
	},

	resolveHubCapability: async function (capabilityName) {
		if (!capabilityName || !this._hubClient) {
			this.sendSocketNotification("ECOSYSTEM_CAPABILITY_RESOLVED", {
				capability: capabilityName || "",
				available: false,
				providers: [],
				unavailable_reason: "HubClient is not initialized"
			});
			return;
		}
		const resolution = await this._hubClient.resolveCapability(capabilityName);
		this.sendSocketNotification("ECOSYSTEM_CAPABILITY_RESOLVED", resolution);
	},

	/**
	 * Policy state as this display knows it when the hub cannot be asked (or its
	 * answer must not be used).
	 * @returns {object} standalone policy state
	 */
	/**
	 * Change the hub-acknowledged flag. Every change bumps a generation counter
	 * so a policy poll can tell that its snapshot of the hub predates the
	 * current acknowledgement and must not be acted on.
	 * @param {boolean} value whether the hub has acknowledged the current freeze
	 */
	_setHubAcked: function (value) {
		const next = Boolean(value);
		if (next !== Boolean(this._freezeHubAcked)) {
			this._freezeAckGen = (this._freezeAckGen || 0) + 1;
		}
		this._freezeHubAcked = next;
	},

	_localFallbackState: function () {
		const state = {
			policy_version: 1,
			mode: this._localFrozen ? "freeze" : "normal",
			authority: "standalone_local",
			frozen: Boolean(this._localFrozen),
			freeze_info: this._localFreezeInfo || null,
			active_override: null,
			overrides: [],
			enrolled_devices_count: 1,
			auto_scan_grants_count: 0
		};
		if (this._localFrozen) {
			// Tell the bar whether the mesh confirmed this freeze. `false` renders
			// as "FROZEN (LOCAL ONLY)" with a Retry Freeze control instead of
			// claiming that automations everywhere are halted.
			state.freeze_confirmed = Boolean(this._freezeHubAcked);
			if (this._freezeDurable === false) {
				// The last write of this freeze failed: it holds for this run
				// only and will be lost on restart.
				state.freeze_durable = false;
			}
		}
		return state;
	},

	/**
	 * Send the current local freeze to the hub. Only a hub answer that is itself
	 * frozen counts as acknowledgement. Never changes the freeze's own details
	 * (reason, channel, since), so a re-delivery after an outage or a restart
	 * carries what the operator originally asked for.
	 * @returns {Promise<object|null>} the hub's frozen state, or null if not acknowledged
	 */
	_deliverFreezeToHub: async function () {
		if (!this._hubClient || typeof this._hubClient.requestFreeze !== "function" || !this._localFreezeInfo) {
			return null;
		}
		// An acknowledgement belongs to the freeze it was requested for. If a
		// newer freeze replaced that one while the hub was answering, the answer
		// says nothing about the newer freeze and must not mark it acknowledged.
		const seq = this._freezeSeq || 0;
		try {
			const state = await this._hubClient.requestFreeze(this._localFreezeInfo.reason, this._localFreezeInfo.channel);
			if (state && state.frozen === true && this._localFrozen && (this._freezeSeq || 0) === seq) {
				this._setHubAcked(true);
				await this._persistFreezeState();
				return state;
			}
		} catch (err) {
			Log.debug(`[${this.name}] Hub freeze broadcast error: ${err.message}`);
		}
		return null;
	},

	fetchPolicyState: async function () {
		await (this._freezeRestorePromise || Promise.resolve());
		if (this._hubClient && typeof this._hubClient.getPolicyState === "function") {
			// Capture the freeze sequence before the (awaited) poll so a stale
			// response cannot clear a freeze that was requested while it was in flight.
			const seqAtPoll = this._freezeSeq || 0;
			const ackGenAtPoll = this._freezeAckGen || 0;
			let state = null;
			try {
				state = await this._hubClient.getPolicyState();
			} catch (err) {
				Log.debug(`[${this.name}] Hub policy fetch error: ${err.message}`);
			}
			if (state) {
				if (!this._localFrozen) {
					this.sendSocketNotification("ECOSYSTEM_POLICY_STATE", state);
					return;
				}
				// Stale = the freeze, or its acknowledgement, changed while this
				// poll was in flight (a newer freeze, or another poll / a retry tap
				// that got it acknowledged). The hub's answer was taken before
				// that, so it must neither acknowledge nor clear anything.
				const stale = (this._freezeSeq || 0) !== seqAtPoll || (this._freezeAckGen || 0) !== ackGenAtPoll;
				if (state.frozen && !stale) {
					// The hub is frozen too: that is the acknowledgement — for
					// the freeze this poll started with, not a newer one.
					if (!this._freezeHubAcked) {
						this._setHubAcked(true);
						await this._persistFreezeState();
					}
					this.sendSocketNotification("ECOSYSTEM_POLICY_STATE", state);
					return;
				}
				if (stale) {
					// Whatever the hub said describes an earlier moment. Show our own.
					this.sendSocketNotification("ECOSYSTEM_POLICY_STATE", this._localFallbackState());
					return;
				}
				// The hub says "not frozen" while this display holds a freeze.
				if (!this._freezeHubAcked) {
					// The hub never confirmed receiving it — it cannot overrule a
					// freeze it has not heard of. Deliver it (again) instead.
					const delivered = await this._deliverFreezeToHub();
					this.sendSocketNotification("ECOSYSTEM_POLICY_STATE", delivered || this._localFallbackState());
					return;
				}
				// Acknowledged earlier and since lifted at the hub, which is the
				// authority once it has acknowledged. This is the ONLY place a
				// local freeze is cleared.
				this._localFrozen = false;
				this._localFreezeInfo = null;
				this._setHubAcked(false);
				await this._persistFreezeState();
				this.sendSocketNotification("ECOSYSTEM_POLICY_STATE", state);
				return;
			}
		}

		this.sendSocketNotification("ECOSYSTEM_POLICY_STATE", this._localFallbackState());
	},

	requestFreeze: async function (payload) {
		await (this._freezeRestorePromise || Promise.resolve());
		if (!this._localFrozen) {
			const reason = payload?.reason || "Emergency wall display freeze";
			const channel = payload?.channel || "magicmirror_display";
			this._freezeSeq = (this._freezeSeq || 0) + 1;
			this._localFrozen = true;
			this._setHubAcked(false);
			this._localFreezeInfo = {
				initiated_by: "magicmirror_display",
				channel: channel,
				reason: reason,
				since: new Date().toISOString()
			};
			// Persist BEFORE telling the display it is frozen: a restart (or power
			// loss) right after the operator sees "frozen" must come back frozen.
			await this._persistFreezeState();
		} else if (this._freezeHubAcked) {
			// Already frozen and acknowledged, and the operator asks again. This
			// request has not reached the hub yet: drop the old acknowledgement
			// (durably) so a hub that was resumed in the meantime cannot clear the
			// freeze until it has acknowledged THIS request.
			this._setHubAcked(false);
			await this._persistFreezeState();
		}
		// Already frozen (a "Retry Freeze" tap, or a tap after a restart restored
		// the freeze): the freeze keeps its original reason, time and sequence —
		// only the delivery to the hub is repeated.

		const delivered = await this._deliverFreezeToHub();
		this.sendSocketNotification("ECOSYSTEM_POLICY_STATE", delivered || this._localFallbackState());
	},

	/**
	 * Relay notification specifically to OpenEye
	 */
	relayToOpenEye: async function (app, notification) {
		// Prefer ecosystem peer for relay
		if (this._ecoClient) {
			try {
				const peer = await this._ecoClient.discover("openeye");
				// The Hub may name another address than the approved one.
				if (peer?.baseUrl === app.host) {
					const result = await peer.post("/api/notifications/", {
						type: notification.type,
						title: notification.title,
						message: notification.message,
						source: "magicmirror",
						priority: notification.urgent ? "high" : "normal",
						timestamp: new Date().toISOString(),
					});
					if (result !== null) {
						Log.info(`[${this.name}] Notification relayed to OpenEye via ecosystem`);
						return;
					}
					// Fall through to legacy method if peer request failed
				}
			} catch {
				// Fall through to legacy method
			}
		}

		// Legacy relay method
		try {
			const headers = { "Content-Type": "application/json" };
			if (app.token) {
				headers["Authorization"] = `Bearer ${app.token}`;
			}

			await fetch(`${app.host}${app.apiPrefix}/notifications/`, {
				method: "POST",
				headers,
				body: JSON.stringify({
					type: notification.type,
					title: notification.title,
					message: notification.message,
					source: "magicmirror",
					priority: notification.urgent ? "high" : "normal",
					timestamp: new Date().toISOString()
				})
			});

			Log.info(`[${this.name}] Notification relayed to OpenEye`);
		} catch (error) {
			Log.warn(`[${this.name}] Failed to relay to OpenEye: ${error.message}`);
		}
	},

	/**
	 * Send current status
	 */
	sendStatus: function () {
		const connected = Object.entries(this.getApprovedConnections()).map(([appId, app]) => [appId, withoutToken(app)]);
		this.sendSocketNotification("ECOSYSTEM_SYNC_STATUS", {
			discovered: Object.keys(this.discoveredApps).length,
			connected: connected.length,
			apps: Object.fromEntries(connected),
			approved: this.approvedApps,
			hub: this._hubClient
				? {
					joined: this._hubClient.isJoined,
					registryUrl: this._hubClient.registryUrl
				}
				: null
		});
	}
});

module.exports.buildMagicMirrorCapabilities = buildMagicMirrorCapabilities;
module.exports._loadEcosystemClient = loadEcosystemClient;
