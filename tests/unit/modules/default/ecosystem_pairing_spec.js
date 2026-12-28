const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

jest.mock(
  "node_helper",
  () => ({ create: (definition) => ({ ...definition }) }),
  { virtual: true }
);
jest.mock(
  "logger",
  () => ({
    log: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn()
  }),
  {
    virtual: true
  }
);

const definition = require("../../../../modules/default/ecosystem/node_helper");

const HOST = "http://localhost:8200";
const API_TOKEN = "mirror-token";
const APPS = {
  openeye: { name: "OpenEye", defaultPort: 8200, apiPrefix: "/api" }
};
const { fetch: originalFetch } = global;
const { MM_DATA_DIR: originalDataDir } = process.env;
let folder, helper, requests, sent;

/**
 * Makes a helper which reads and writes the test's own data folder.
 * @param {object} [state] - saved state it starts with
 * @returns {object} the helper
 */
function createHelper(state = {}) {
  const file = path.join(folder, "config", "ecosystem.json");
  return {
    ...definition,
    name: "ecosystem",
    configPath: path.join(folder, "config"),
    ecosystemPath: file,
    connectedApps: {},
    approvedApps: {},
    discoveredApps: {},
    _ecoClient: { discover: async () => null },
    getConfiguredHost: () => undefined,
    getLocalNetworkInfo: () => [],
    sendSocketNotification: (name, payload) => sent.push({ name, payload }),
    ...state
  };
}

const readSavedState = () =>
  JSON.parse(fs.readFileSync(helper.ecosystemPath, "utf8"));
const lastSent = (name) =>
  sent.filter((message) => message.name === name).at(-1)?.payload;
const tokenRequests = () =>
  requests
    .filter(({ body }) => body?.includes(API_TOKEN))
    .map(({ url }) => url);

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "mm-pairing-"));
  process.env.MM_DATA_DIR = folder;
  fs.mkdirSync(path.join(folder, "config"));
  fs.writeFileSync(
    path.join(folder, "config", ".api_token"),
    JSON.stringify({ token: API_TOKEN, host: "x" })
  );
  requests = [];
  sent = [];
  global.fetch = jest.fn(async (url, options = {}) => {
    requests.push({ url, ...options });
    return {
      ok: true,
      json: async () =>
        options.method === "POST" ? { token: "app-token" } : { version: "1" }
    };
  });
  helper = createHelper();
});

afterEach(() => {
  global.fetch = originalFetch;
  if (originalDataDir === undefined) delete process.env.MM_DATA_DIR;
  else process.env.MM_DATA_DIR = originalDataDir;
  fs.rmSync(folder, { recursive: true, force: true });
});

describe("pairing with a companion app", () => {
  it("contacts no app which has not been approved", async () => {
    await helper.discoverApps(APPS, 100);
    requests = [];
    await helper.connectToApp("openeye", HOST, "/api");

    expect(requests).toEqual([]);
    expect(helper.connectedApps).toEqual({});
    expect(lastSent("ECOSYSTEM_ERROR").message).toMatch(/approve/i);
  });

  it("gives the token to an app once it is approved", async () => {
    await helper.discoverApps(APPS, 100);
    await helper.approveApp("openeye", HOST);

    expect(tokenRequests()).toEqual([`${HOST}/api/ecosystem/connect`]);
    expect(helper.connectedApps.openeye.token).toBe("app-token");
  });

  it("does not follow a redirect with the token", async () => {
    await helper.discoverApps(APPS, 100);
    await helper.approveApp("openeye", HOST);

    expect(requests.find(({ method }) => method === "POST").redirect).toBe(
      "error"
    );
  });

  it.each([
    ["an address which was not found", "openeye", "http://other.example"],
    ["an app which was not found", "homebridge", HOST],
    ["a name which every object has", "constructor", undefined]
  ])("does not approve %s", async (name, appId, host) => {
    await helper.discoverApps(APPS, 100);
    requests = [];
    await helper.approveApp(appId, host);

    expect(requests).toEqual([]);
    expect(helper.approvedApps).toEqual({});
    expect(lastSent("ECOSYSTEM_ERROR")).toBeDefined();
  });

  it("does not use the approval for another address", async () => {
    await helper.discoverApps(APPS, 100);
    await helper.approveApp("openeye", HOST);
    requests = [];
    await helper.connectToApp("openeye", "http://other.example", "/api");

    expect(requests).toEqual([]);
  });

  it("remembers the approval after a restart, until it is removed", async () => {
    await helper.discoverApps(APPS, 100);
    await helper.approveApp("openeye", HOST);

    const restarted = createHelper();
    await restarted.loadEcosystemState();
    expect(restarted.approvedApps.openeye.host).toBe(HOST);

    await restarted.removeApp("openeye");
    const again = createHelper();
    await again.loadEcosystemState();
    expect(again.approvedApps).toEqual({});
    expect(again.connectedApps).toEqual({});
  });

  it("stays removed if it is removed while it connects", async () => {
    await helper.discoverApps(APPS, 100);
    const answer = global.fetch;
    global.fetch = jest.fn(async (url, options) => {
      if (options.method === "POST") await helper.removeApp("openeye");
      return answer(url, options);
    });
    await helper.approveApp("openeye", HOST);

    expect(helper.connectedApps).toEqual({});
  });

  it.each([
    ["was never approved", {}],
    [
      "was approved at another address",
      { openeye: { host: "http://192.0.2.7:8200", apiPrefix: "/api" } }
    ]
  ])("does not use a saved connection which %s", async (name, approvedApps) => {
    const connectedApps = {
      openeye: { host: HOST, apiPrefix: "/api", token: "app-token" }
    };
    helper = createHelper({ connectedApps, approvedApps });
    await helper.syncUsers("openeye", "push");
    await helper.syncIntegrations("openeye", "pull");
    await helper.relayNotification({ title: "x" }, ["openeye"], {
      openeye: { enabled: true }
    });
    await helper.discoverApps({}, 100);
    helper.sendStatus();

    expect(requests).toEqual([]);
    expect(lastSent("ECOSYSTEM_SYNC_STATUS").apps).toEqual({});
  });

  it("relays a notification to the approved address, even if the Hub names another", async () => {
    await helper.discoverApps(APPS, 100);
    await helper.approveApp("openeye", HOST);
    const post = jest.fn(async () => ({ ok: true }));
    const relay = () =>
      helper.relayNotification({ title: "x" }, ["openeye"], {
        openeye: { enabled: true }
      });
    requests = [];

    helper._ecoClient = {
      discover: async () => ({ baseUrl: "http://other.example", post })
    };
    await relay();
    expect(post).not.toHaveBeenCalled();
    expect(requests.map(({ url }) => new URL(url).origin)).toEqual([HOST]);

    helper._ecoClient = { discover: async () => ({ baseUrl: HOST, post }) };
    await relay();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("sends no token to an app which is removed before it answers", async () => {
    await helper.discoverApps(APPS, 100);
    const answer = global.fetch;
    global.fetch = jest.fn(async (url, options) => {
      await helper.removeApp("openeye");
      return answer(url, options);
    });
    await helper.approveApp("openeye", HOST);

    expect(tokenRequests()).toEqual([]);
  });

  it("sends no token to an app which is removed while the token is read", async () => {
    await helper.discoverApps(APPS, 100);
    const { readFile } = fs.promises;
    const slowRead = jest
      .spyOn(fs.promises, "readFile")
      .mockImplementationOnce(async (...args) => {
        await helper.removeApp("openeye");
        return readFile(...args);
      });
    await helper.approveApp("openeye", HOST);
    slowRead.mockRestore();

    expect(helper.approvedApps).toEqual({});
    expect(tokenRequests()).toEqual([]);
  });

  it("saves the latest state when an earlier save takes longer", async () => {
    const { writeFile } = fs.promises;
    const slowFirst = jest
      .spyOn(fs.promises, "writeFile")
      .mockImplementationOnce(async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return writeFile(...args);
      });
    helper.approvedApps = { openeye: { host: HOST } };
    const first = helper.saveEcosystemState();
    helper.approvedApps = {};
    await Promise.all([first, helper.saveEcosystemState()]);
    slowFirst.mockRestore();

    expect(
      JSON.parse(fs.readFileSync(helper.ecosystemPath, "utf8")).approvedApps
    ).toEqual({});
    expect(fs.statSync(helper.ecosystemPath).mode & 0o777).toBe(0o600);
  });

  it("says when an approval or a removal could not be saved", async () => {
    await helper.discoverApps(APPS, 100);
    const failing = jest
      .spyOn(fs.promises, "rename")
      .mockRejectedValue(new Error("disk full"));
    await helper.approveApp("openeye", HOST);
    const approval = lastSent("ECOSYSTEM_ERROR");
    sent = [];
    await helper.removeApp("openeye");
    const removal = lastSent("ECOSYSTEM_ERROR");
    failing.mockRestore();

    expect(approval?.message).toMatch(/could not be saved/);
    expect(removal?.message).toMatch(/could not be saved/);
    expect(helper.approvedApps).toEqual({});

    sent = [];
    await helper.discoverApps({}, 100);
    expect(lastSent("ECOSYSTEM_ERROR")).toBeUndefined();
    expect(readSavedState().approvedApps).toEqual({});
  });

  it("reports no connection for an app which is removed while it is saved", async () => {
    await helper.discoverApps(APPS, 100);
    const { rename } = fs.promises;
    let saves = 0;
    const removing = jest
      .spyOn(fs.promises, "rename")
      .mockImplementation(async (...args) => {
        // The first save holds the approval, the second one the connection.
        saves += 1;
        if (saves === 2) helper.removeApp("openeye");
        return rename(...args);
      });
    await helper.approveApp("openeye", HOST);
    await helper.saveEcosystemState();
    removing.mockRestore();

    expect(lastSent("ECOSYSTEM_APP_CONNECTED")).toBeUndefined();
    expect(lastSent("ECOSYSTEM_ERROR")).toBeUndefined();
    expect(readSavedState().approvedApps).toEqual({});
  });

  it("says when the app was approved but did not answer with a token", async () => {
    global.fetch = jest.fn(async (url, { method } = {}) => ({
      ok: method !== "POST",
      json: async () => ({})
    }));
    await helper.discoverApps(APPS, 100);
    await helper.approveApp("openeye", HOST);

    expect(lastSent("ECOSYSTEM_SYNC_STATUS").apps.openeye.paired).toBe(false);
    expect(lastSent("ECOSYSTEM_SYNC_STATUS").approved.openeye.host).toBe(HOST);
  });

  it("never sends an app's token to the page", async () => {
    await helper.discoverApps(APPS, 100);
    await helper.approveApp("openeye", HOST);
    // Found again only as a saved connection.
    await helper.discoverApps({}, 100);

    expect(lastSent("ECOSYSTEM_APPS_FOUND").apps.openeye.host).toBe(HOST);
    expect(lastSent("ECOSYSTEM_SYNC_STATUS").apps.openeye.paired).toBe(true);
    expect(JSON.stringify(sent)).not.toContain("app-token");
  });
});

describe("looking for companion apps", () => {
  it("uses an address from config.js, not one the page names", async () => {
    const apps = { openeye: { ...APPS.openeye, host: "http://other.example" } };
    await helper.discoverApps(apps, 100);
    expect(helper.discoveredApps.openeye.host).toBe(HOST);

    helper.getConfiguredHost = () => "http://192.0.2.7:8200";
    await helper.discoverApps(apps, 100);
    expect(helper.discoveredApps.openeye.host).toBe("http://192.0.2.7:8200");

    expect(requests.some(({ url }) => url.includes("other.example"))).toBe(
      false
    );
  });

  it.each([
    ["port", { defaultPort: "80@other.example", apiPrefix: "/api" }],
    ["path", { defaultPort: 8200, apiPrefix: "@other.example/api" }]
  ])("ignores a %s which would lead to another address", async (name, app) => {
    await helper.discoverApps({ openeye: app }, 100);

    expect(requests).toEqual([]);
    expect(helper.discoveredApps).toEqual({});
  });

  it("reads the address from the ecosystem module's settings", () => {
    const file = path.join(folder, "config", "config.js");
    fs.writeFileSync(
      file,
      `module.exports = { modules: [{ module: "clock" }, { module: "ecosystem", config: { apps: { openeye: { host: "${HOST}" } } } }] };`
    );
    const { configuration_file: saved } = global;
    global.configuration_file = file;

    expect(definition.getConfiguredHost("openeye")).toBe(HOST);
    expect(definition.getConfiguredHost("homebridge")).toBeUndefined();
    global.configuration_file = saved;
  });
});
