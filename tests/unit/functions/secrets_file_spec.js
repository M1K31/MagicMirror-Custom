const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const express = require("express");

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

const load = (name) => require(`../../../modules/default/${name}/node_helper`);
const { MM_DATA_DIR: originalDataDir } = process.env;
const { fetch: originalFetch } = global;
const { root_path: originalRootPath } = global;
let folder, sent;

const secretsFile = () => path.join(folder, "config", "secrets.json");
const write = (secrets) =>
  fs.writeFileSync(secretsFile(), JSON.stringify(secrets));
const read = () => JSON.parse(fs.readFileSync(secretsFile(), "utf8"));
const lastSent = (name) =>
  sent.filter((message) => message.name === name).at(-1)?.payload;

/**
 * Makes a module's helper, which reads and writes the test's own data folder.
 * @param {string} name - the module
 * @param {object} [state] - values to add
 * @returns {object} the helper
 */
const createHelper = (name, state = {}) => ({
  ...load(name),
  name,
  sendSocketNotification: (notification, payload) =>
    sent.push({ name: notification, payload }),
  ...state
});

/**
 * Starts a helper, and waits until it has read its files.
 * @param {string} name - the module
 * @returns {Promise<object>} the helper
 */
async function startHelper(name) {
  const helper = createHelper(name);
  helper.start();
  await new Promise((resolve) => {
    setTimeout(resolve, 50);
  });
  return helper;
}

/**
 * Saves a service through the API, as a companion app does.
 * @param {string} service - the service
 * @param {object} config - its values
 * @returns {Promise<number>} the status code
 */
async function putService(service, config) {
  const { createApiRouter } = require("../../../js/api");
  const server = http.createServer(
    express().use(
      "/api",
      createApiRouter({}, { emit: jest.fn() }, "mirror-token")
    )
  );
  await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const response = await originalFetch(
    `http://127.0.0.1:${server.address().port}/api/services/${service}`,
    {
      method: "PUT",
      headers: {
        Authorization: "Bearer mirror-token",
        "Content-Type": "application/json"
      },
      body: JSON.stringify(config)
    }
  );
  await response.text();
  await new Promise((resolve) => {
    server.close(resolve);
  });
  return response.status;
}

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "mm-secrets-"));
  fs.mkdirSync(path.join(folder, "config"));
  process.env.MM_DATA_DIR = folder;
  global.root_path = folder;
  sent = [];
});

afterEach(() => {
  if (originalDataDir === undefined) delete process.env.MM_DATA_DIR;
  else process.env.MM_DATA_DIR = originalDataDir;
  global.root_path = originalRootPath;
  global.fetch = originalFetch;
  fs.rmSync(folder, { recursive: true, force: true });
});

describe("secrets.json", () => {
  it("keeps what Settings, the AI module and the API each saved", async () => {
    write({ added_by_hand: "x" });
    const settings = await startHelper("settings");
    const ai = await startHelper("ai");

    await ai.saveApiKey("openai", "ai-key");
    await settings.saveServiceConfig("homeassistant", {
      host: "http://ha",
      token: "ha-token"
    });
    expect(await putService("spotify", { clientId: "id" })).toBe(200);
    await ai.saveApiKey("anthropic", "other-key");

    expect(read()).toMatchObject({
      added_by_hand: "x",
      openai_api_key: "ai-key",
      anthropic_api_key: "other-key",
      homeassistant: { host: "http://ha", token: "ha-token" },
      spotify: { clientId: "id" }
    });
  });

  it("keeps changes which are made at the same time", async () => {
    write({});
    const settings = await startHelper("settings");
    const ai = await startHelper("ai");
    await Promise.all([
      settings.saveServiceConfig("homeassistant", { token: "ha-token" }),
      ai.saveApiKey("openai", "ai-key"),
      putService("spotify", { clientId: "id" }),
      settings.saveServiceConfig("openweathermap", { apiKey: "weather-key" })
    ]);

    expect(Object.keys(read()).sort()).toEqual([
      "homeassistant",
      "openai_api_key",
      "openweathermap",
      "spotify"
    ]);
  });

  it("keeps every saved service when a companion app's services are added", async () => {
    write({
      openai_api_key: "ai-key",
      googlecalendar: { icalUrl: "x" },
      homeassistant: { host: "http://ha" }
    });
    const app = { host: "http://localhost:8200", apiPrefix: "/api" };
    const ecosystem = createHelper("ecosystem", {
      configPath: path.join(folder, "config"),
      connectedApps: { openeye: app },
      approvedApps: { openeye: app }
    });
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({
        homeassistant: { host: "http://other" },
        spotify: { clientId: "id" }
      })
    }));
    await ecosystem.syncIntegrations("openeye", "pull");

    expect(read()).toEqual({
      openai_api_key: "ai-key",
      googlecalendar: { icalUrl: "x" },
      homeassistant: { host: "http://ha" },
      spotify: { clientId: "id" }
    });
    expect(lastSent("ECOSYSTEM_INTEGRATIONS_SYNCED").services).toEqual([
      "homeassistant",
      "spotify"
    ]);
  });

  it("is read again when it was changed after the start", async () => {
    write({});
    const settings = await startHelper("settings");
    const ai = await startHelper("ai");
    write({ openai_api_key: "ai-key", homeassistant: { host: "http://ha" } });
    ai.callOpenAI = jest.fn(async () => ai.secrets.openai_api_key);
    await ai.sendToAI({ provider: "openai" });
    const socket = { emit: jest.fn() };
    await settings.sendServiceConfigs(socket);

    expect(lastSent("AI_RESPONSE").response).toBe("ai-key");
    expect(socket.emit.mock.calls[0][1].services.homeassistant.host).toBe(
      "http://ha"
    );
  });

  it("is not replaced when it cannot be read", async () => {
    const damaged = '{ "openai_api_key": "ai-key", }';
    fs.writeFileSync(secretsFile(), damaged);
    const settings = await startHelper("settings");
    const ai = await startHelper("ai");
    await settings.saveServiceConfig("homeassistant", { token: "ha-token" });
    await ai.saveApiKey("openai", "new-key");

    expect(await putService("spotify", { clientId: "id" })).toBe(500);
    expect(lastSent("SETTINGS_ERROR").message).toMatch(/secrets\.json/);
    expect(lastSent("AI_ERROR").error).toMatch(/secrets\.json/);
    expect(JSON.stringify(sent)).not.toContain("ai-key");
    expect(fs.readFileSync(secretsFile(), "utf8")).toBe(damaged);

    // A failed change does not stop the next one.
    write({});
    await ai.saveApiKey("openai", "new-key");
    expect(read()).toEqual({ openai_api_key: "new-key" });
  });

  it("can be read only by the user who runs the mirror, and stays a link if it is one", async () => {
    const target = path.join(folder, "elsewhere.json");
    fs.writeFileSync(target, "{}", { mode: 0o644 });
    fs.symlinkSync(target, secretsFile());
    const ai = await startHelper("ai");
    await ai.saveApiKey("openai", "ai-key");

    expect(fs.lstatSync(secretsFile()).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(target, "utf8"))).toEqual({
      openai_api_key: "ai-key"
    });
    // Windows has no such modes.
    if (process.platform !== "win32")
      expect(fs.statSync(target).mode & 0o777).toBe(0o600);
  });

  it("is saved where a link points, even if there is no file yet", async () => {
    fs.symlinkSync("elsewhere.json", secretsFile());
    const ai = await startHelper("ai");
    await ai.saveApiKey("openai", "ai-key");

    expect(fs.lstatSync(secretsFile()).isSymbolicLink()).toBe(true);
    expect(read()).toEqual({ openai_api_key: "ai-key" });
  });

  it("does not depend on files left from an earlier save, and leaves none", async () => {
    write({});
    fs.writeFileSync(`${secretsFile()}.tmp`, "left", { mode: 0o644 });
    const ai = await startHelper("ai");
    await ai.saveApiKey("openai", "ai-key");
    if (process.platform !== "win32")
      expect(fs.statSync(secretsFile()).mode & 0o777).toBe(0o600);

    const failing = jest
      .spyOn(fs.promises, "rename")
      .mockRejectedValue(new Error("disk full"));
    await ai.saveApiKey("openai", "new-key");
    failing.mockRestore();
    expect(lastSent("AI_ERROR").error).toMatch(/not saved/);
    expect(read()).toEqual({ openai_api_key: "ai-key" });
    expect(fs.readdirSync(path.join(folder, "config")).sort()).toEqual([
      "secrets.json",
      "secrets.json.tmp"
    ]);
  });

  describe("and HomeKit", () => {
    const DAMAGED = "{ damaged";
    let pairSetup, settings;

    beforeEach(async () => {
      pairSetup = jest.fn();
      const device = {
        id: "lamp",
        name: "Lamp",
        address: "192.0.2.8",
        port: 80,
        ci: 5
      };
      jest.doMock(
        "hap-controller",
        () => ({
          IPDiscovery: class {
            on(name, found) {
              this.found = found;
            }
            async start() {
              this.found(device);
            }
            async stop() {}
          },
          HttpClient: class {
            pairSetup = pairSetup;
            getLongTermData = () => ({ key: "pairing-key" });
          }
        }),
        { virtual: true }
      );
      write({ openai_api_key: "ai-key" });
      settings = await startHelper("settings");
      // The helper searches for five seconds.
      jest
        .spyOn(global, "setTimeout")
        .mockImplementation((done) => setImmediate(done));
    });

    afterEach(() => {
      global.setTimeout.mockRestore();
      jest.dontMock("hap-controller");
    });

    it("pairs no device when the pairing could not be saved", async () => {
      fs.writeFileSync(secretsFile(), DAMAGED);
      await settings.pairHomeKitDevice("lamp", "12345678");

      expect(pairSetup).not.toHaveBeenCalled();
      expect(lastSent("HOMEKIT_ERROR").message).toMatch(/secrets\.json/);
    });

    it("keeps a pairing which could not be saved until it is", async () => {
      pairSetup.mockImplementation(async () =>
        fs.writeFileSync(secretsFile(), DAMAGED)
      );
      await settings.pairHomeKitDevice("lamp", "12345678");
      expect(lastSent("HOMEKIT_PAIRED")).toBeUndefined();
      expect(lastSent("HOMEKIT_ERROR").message).toMatch(
        /is paired, but .*not saved/
      );
      expect(JSON.stringify(sent)).not.toContain("pairing-key");

      write({ openai_api_key: "ai-key" });
      await settings.pairHomeKitDevice("lamp", "12345678");
      expect(pairSetup).toHaveBeenCalledTimes(1);
      expect(lastSent("HOMEKIT_PAIRED")).toEqual({
        deviceId: "lamp",
        deviceName: "Lamp"
      });
      expect(read()).toMatchObject({
        openai_api_key: "ai-key",
        homekit: {
          devices: [{ id: "lamp", pairingData: { key: "pairing-key" } }]
        }
      });
    });
  });
});
