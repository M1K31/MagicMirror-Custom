const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const express = require("express");
const { JSDOM } = require("jsdom");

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

const definition = require("../../../../modules/default/settings/node_helper");

const SECRET = "keep-this-on-the-server";
const HOST = "http://192.0.2.5:8123";
const { MM_DATA_DIR: originalDataDir } = process.env;
const { root_path: originalRootPath } = global;
let folder, helper, sent;

const socket = { emit: (name, payload) => sent.push({ name, payload }) };
const lastSent = (name) =>
  sent.filter((message) => message.name === name).at(-1)?.payload;
const secretsFile = () => path.join(folder, "config", "secrets.json");
const saveServices = (services) =>
  fs.writeFileSync(secretsFile(), JSON.stringify(services));
const savedServices = () => JSON.parse(fs.readFileSync(secretsFile(), "utf8"));

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "mm-services-"));
  fs.mkdirSync(path.join(folder, "config"));
  process.env.MM_DATA_DIR = folder;
  global.root_path = folder;
  sent = [];
  helper = {
    ...definition,
    name: "settings",
    sendSocketNotification: (name, payload) => sent.push({ name, payload })
  };
  saveServices({
    openai_api_key: SECRET,
    homeassistant: { host: HOST, token: SECRET },
    googlecalendar: {
      icalUrl: `https://calendar.example/${SECRET}/basic.ics`
    },
    openeye: { host: `http://admin:${SECRET}@192.0.2.6`, token: "" },
    spotify: {
      clientId: "public-id",
      clientSecret: SECRET,
      oauthState: SECRET
    },
    homekit: {
      devices: [
        { id: "lamp", name: "Lamp", pairingData: { iOSDeviceLTSK: SECRET } }
      ]
    },
    custom: { pin: SECRET }
  });
});

afterEach(() => {
  if (originalDataDir === undefined) delete process.env.MM_DATA_DIR;
  else process.env.MM_DATA_DIR = originalDataDir;
  global.root_path = originalRootPath;
  fs.rmSync(folder, { recursive: true, force: true });
});

describe("saved service credentials", () => {
  it("stay on the server when a page asks for the settings", async () => {
    await helper.sendServiceConfigs(socket);
    const { services } = lastSent("SETTINGS_CONFIG");

    expect(JSON.stringify(sent)).not.toContain(SECRET);
    expect(services.homeassistant).toEqual({
      connected: false,
      host: HOST,
      savedFields: ["token"]
    });
    expect(services.googlecalendar.savedFields).toEqual(["icalUrl"]);
    expect(services.openeye.savedFields).toEqual(["host"]);
    expect(services.spotify.clientId).toBe("public-id");
    expect(services).not.toHaveProperty("openai_api_key");
  });

  it("stay on the server when HomeKit devices are listed", async () => {
    jest.doMock(
      "hap-controller",
      () => {
        throw new Error("not installed");
      },
      { virtual: true }
    );
    await helper.discoverHomeKitDevices();
    jest.dontMock("hap-controller");

    expect(lastSent("HOMEKIT_DEVICES").devices).toEqual([
      expect.objectContaining({ id: "lamp", name: "Lamp", paired: true })
    ]);
    expect(JSON.stringify(sent)).not.toContain(SECRET);
  });

  it("are kept when they are left out, and removed when they are emptied", async () => {
    await helper.saveServiceConfig("homeassistant", { host: HOST });
    expect(savedServices().homeassistant.token).toBe(SECRET);
    expect(lastSent("SETTINGS_SAVED").config.savedFields).toEqual(["token"]);

    await helper.saveServiceConfig("homeassistant", { host: HOST, token: "" });
    expect(savedServices().homeassistant.token).toBe("");
    expect(lastSent("SETTINGS_SAVED").config.savedFields).toEqual([]);
    expect(JSON.stringify(sent)).not.toContain(SECRET);
  });

  it("are used to test the saved address", async () => {
    helper.testHomeAssistant = jest.fn(async () => true);
    await helper.testConnection("homeassistant", { host: HOST });

    expect(helper.testHomeAssistant).toHaveBeenCalledWith(
      expect.objectContaining({ host: HOST, token: SECRET })
    );
    expect(lastSent("SETTINGS_TEST_RESULT").success).toBe(true);
  });

  it.each([["http://198.51.100.9"], [""], [[HOST]]])(
    "are not used for another address: %j",
    async (host) => {
      helper.testHomeAssistant = jest.fn(async () => true);
      await helper.testConnection("homeassistant", { host });
      await helper.saveServiceConfig("homeassistant", { host });

      expect(helper.testHomeAssistant).not.toHaveBeenCalled();
      expect(lastSent("SETTINGS_TEST_RESULT").error).toMatch(/address changed/);
      expect(lastSent("SETTINGS_ERROR").message).toMatch(/address changed/);
      expect(savedServices().homeassistant).toEqual({
        host: HOST,
        token: SECRET
      });

      await helper.saveServiceConfig("homeassistant", { host, token: "new" });
      expect(savedServices().homeassistant).toMatchObject({
        host,
        token: "new"
      });
    }
  );
});

describe("the service API", () => {
  it.each([
    ["PUT", "", "SERVICE_UPDATED"],
    ["POST", "/test", "TEST_SERVICE"]
  ])(
    "does not pass credentials on to the pages: %s",
    async (method, suffix, action) => {
      const io = { emit: jest.fn() };
      const { createApiRouter } = require("../../../../js/api");
      const app = express().use(
        "/api",
        createApiRouter({}, io, "mirror-token")
      );
      const server = http.createServer(app);
      await new Promise((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
      });
      const response = await fetch(
        `http://127.0.0.1:${server.address().port}/api/services/homeassistant${suffix}`,
        {
          method,
          headers: {
            Authorization: "Bearer mirror-token",
            "Content-Type": "application/json"
          },
          body: JSON.stringify({ host: HOST, token: SECRET })
        }
      );
      await response.text();
      await new Promise((resolve) => {
        server.close(resolve);
      });

      expect(response.status).toBe(200);
      expect(io.emit).toHaveBeenCalledWith("REMOTE_ACTION", {
        action,
        service: "homeassistant"
      });
    }
  );
});

describe("the service form", () => {
  const SERVICE = { fields: ["host", "token"] };
  const replaced = {};
  let page;

  beforeEach(() => {
    const { window } = new JSDOM(
      '<div id="config-homeassistant"></div><div id="config-openeye"><input name="token" value="half-typed"></div>'
    );
    let registered;
    const globals = {
      document: window.document,
      Log: { info: jest.fn() },
      Module: {
        register: (name, module) => {
          registered = module;
        }
      }
    };
    for (const [name, value] of Object.entries(globals)) {
      replaced[name] = global[name];
      global[name] = value;
    }
    jest.isolateModules(() =>
      require("../../../../modules/default/settings/settings")
    );
    page = {
      ...registered,
      config: { services: { homeassistant: SERVICE, openeye: SERVICE } },
      serviceConfigs: {},
      showNotification: jest.fn(),
      sendSocketNotification: (name, payload) => sent.push({ name, payload })
    };
    page.socketNotificationReceived("SETTINGS_SAVED", {
      service: "homeassistant",
      config: { host: HOST, savedFields: ["token"] }
    });
    document.getElementById("config-homeassistant").innerHTML =
      page.createServiceFields(
        "homeassistant",
        SERVICE,
        page.serviceConfigs.homeassistant
      );
    page.attachSavedValueButtons();
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(replaced)) global[name] = value;
  });

  const token = () => document.getElementById("homeassistant-token");
  const save = () => {
    page.saveServiceConfig("homeassistant");
    return lastSent("SETTINGS_SAVE_SERVICE").config;
  };

  it("says that a value is saved, and leaves it out unless it is typed again", () => {
    expect(token().value).toBe("");
    expect(token().placeholder).toMatch(/saved/i);
    expect(save()).toEqual({ host: HOST });
    page.testConnection("homeassistant");
    expect(lastSent("SETTINGS_TEST_CONNECTION").config).toEqual({ host: HOST });

    token().value = "new";
    expect(save()).toEqual({ host: HOST, token: "new" });
  });

  it("does not keep a typed value once it is saved", () => {
    token().value = "new";
    save();
    page.socketNotificationReceived("SETTINGS_SAVED", {
      service: "homeassistant",
      config: { host: HOST, savedFields: ["token"] }
    });

    expect(token().value).toBe("");
    expect(save()).toEqual({ host: HOST });
    expect(document.querySelector("#config-openeye input").value).toBe(
      "half-typed"
    );
    document.querySelector(".remove-saved-btn").click();
    expect(save()).toEqual({ host: HOST, token: "" });
  });

  it("shows a saved value as text", () => {
    const host = `http://x"><img src=y onerror='z'>&amp;`;
    const form = document.getElementById("config-homeassistant");
    form.innerHTML = page.createServiceFields("homeassistant", SERVICE, {
      host
    });

    expect(form.querySelector("img")).toBeNull();
    expect(document.getElementById("homeassistant-host").value).toBe(host);
  });

  it("can remove a saved value", () => {
    document.querySelector(".remove-saved-btn").click();
    expect(save()).toEqual({ host: HOST, token: "" });
    expect(document.querySelector(".remove-saved-btn")).toBeNull();
  });
});
