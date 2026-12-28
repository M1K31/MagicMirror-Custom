const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const WebSocket = require("ws");

jest.mock(
  "logger",
  () => ({
    info: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn()
  }),
  {
    virtual: true
  }
);

const LOCAL = ["127.0.0.1", "::ffff:127.0.0.1", "::1"];
const SYSTEM_INFO = ["SETTINGS_GET_SYSTEM_INFO", "SETTINGS_SYSTEM_INFO"];
const env = { ECOSYSTEM_REGISTRY_URL: "http://127.0.0.1:9" };
const saved = {};
let folder, port, server;

const freePort = () =>
  new Promise((resolve) => {
    const probe = http.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port: found } = probe.address();
      probe.close(() => resolve(found));
    });
  });

/**
 * Starts the web server with the Settings helper, as js/app.js does.
 * @param {object} options - settings to change
 */
async function startMirror(options = {}) {
  port = await freePort();
  const Server = require("../../../js/server");
  server = new Server({
    address: "127.0.0.1",
    port,
    ipWhitelist: LOCAL,
    httpHeaders: {},
    modules: [],
    ...options
  });
  const { io } = await server.open();
  const Settings = require("../../../modules/default/settings/node_helper");
  const helper = new Settings();
  helper.setName("settings");
  helper.setSocketIO(io);
  helper.start();
}

/** Stops the web server, if it runs. */
async function stopMirror() {
  if (server) await server.close();
  server = null;
}

/**
 * Opens a socket and joins the Settings channel.
 * @param {object} headers - request headers
 * @returns {Promise<{status: number}|{messages: string[], ask: Function, close: Function}>} the refusal, or the client
 */
function join(headers = {}) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(
      `ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`,
      { headers }
    );
    const messages = [];
    let waiting = null;
    socket.on("unexpected-response", (req, res) => {
      res.resume();
      resolve({ status: res.statusCode });
    });
    socket.on("error", reject);
    socket.on("message", (data) => {
      const text = String(data);
      if (text.startsWith("0")) socket.send("40/settings,");
      else if (text.startsWith("40/settings"))
        resolve({
          messages,
          close: () => socket.close(),
          ask: (question, reply) =>
            new Promise((answer) => {
              waiting = { reply, answer };
              socket.send(`42/settings,["${question}",{}]`);
            })
        });
      else if (text.startsWith("42/settings,")) {
        const [name, payload] = JSON.parse(text.slice("42/settings,".length));
        messages.push(name);
        if (waiting?.reply === name) waiting.answer(payload);
      }
    });
  });
}

/**
 * Starts a connection over plain HTTP. fetch() sets some of these headers itself.
 * @param {string} query - query string
 * @param {object} headers - request headers
 * @returns {Promise<number>} the status code
 */
const poll = (query, headers) =>
  new Promise((resolve, reject) => {
    http
      .get(
        `http://127.0.0.1:${port}/socket.io/?${query}`,
        { headers },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        }
      )
      .on("error", reject);
  });

const tokenFile = () => path.join(folder, "config", ".api_token");
const readToken = () => JSON.parse(fs.readFileSync(tokenFile(), "utf8"));
const callApi = async (token) =>
  (
    await fetch(`http://127.0.0.1:${port}/api/v1/info`, {
      headers: { Authorization: `Bearer ${token}` }
    })
  ).status;

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "mm-access-"));
  for (const [name, value] of Object.entries({
    ...env,
    MM_DATA_DIR: folder,
    MM_PORT: undefined
  })) {
    saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  global.root_path = path.resolve(__dirname, "../../..");
  global.version = "test";
});

afterEach(async () => {
  await stopMirror();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(folder, { recursive: true, force: true });
});

describe("socket connections", () => {
  it("are refused for a device which is not in ipWhitelist", async () => {
    await startMirror({ ipWhitelist: ["192.0.2.1"] });

    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(403);
    // Socket.IO answers every refused WebSocket with 400.
    expect((await join()).status).toBe(400);
    expect(
      (
        await fetch(
          `http://127.0.0.1:${port}/socket.io/?EIO=4&transport=polling`
        )
      ).status
    ).toBe(403);
  });

  it.each([[["127.0.0.0/8", "::ffff:127.0.0.0/104"]], [[]]])(
    "are accepted with ipWhitelist %j",
    async (ipWhitelist) => {
      await startMirror({ ipWhitelist });
      const client = await join();

      expect(client.status).toBeUndefined();
      client.close();
    }
  );

  it.each(["http://other.example", "null"])(
    "are refused for a page from %s",
    async (origin) => {
      await startMirror();
      expect((await join({ Origin: origin })).status).toBeGreaterThanOrEqual(
        400
      );
    }
  );

  it.each([
    ["loaded as a script", "EIO=3&transport=polling&j=0", {}],
    [
      "sent by another site",
      "EIO=4&transport=polling",
      { "Sec-Fetch-Site": "cross-site" }
    ],
    [
      "sent by another port of this computer",
      "EIO=4&transport=polling",
      { "Sec-Fetch-Site": "same-site" }
    ]
  ])(
    "are refused for a request without an origin which is %s",
    async (name, query, headers) => {
      await startMirror();
      expect(await poll(query, headers)).toBe(403);
    }
  );

  it.each([
    [
      "the mirror's own page",
      "EIO=4&transport=polling",
      { "Sec-Fetch-Site": "same-origin" }
    ],
    ["another program", "EIO=4&transport=polling", {}],
    ["an older client", "EIO=3&transport=polling", {}]
  ])("are accepted without an origin for %s", async (name, query, headers) => {
    await startMirror();
    expect(await poll(query, headers)).toBe(200);
  });

  it("are accepted for the mirror's own page and for the origins in corsOrigins", async () => {
    await startMirror({ corsOrigins: ["https://mirror.example"] });

    for (const origin of [
      `http://localhost:${port}`,
      `http://127.0.0.1:${port}`,
      "https://mirror.example"
    ]) {
      const client = await join({ Origin: origin });
      expect(client.status).toBeUndefined();
      client.close();
    }
  });
});

describe("the API token", () => {
  it("goes only to the client which asked for it", async () => {
    await startMirror();
    const asking = await join();
    const other = await join();

    const info = await asking.ask(...SYSTEM_INFO);
    // This answer arrives after anything the other client was sent before.
    await other.ask("SETTINGS_GET_CONFIG", "SETTINGS_CONFIG");

    expect(info.apiToken).toBe(readToken().token);
    expect(other.messages).not.toContain("SETTINGS_SYSTEM_INFO");
    asking.close();
    other.close();
  });

  it("shown in Settings is accepted by the API", async () => {
    await startMirror();
    const client = await join();
    const { apiToken } = await client.ask(...SYSTEM_INFO);
    client.close();

    expect(await callApi(apiToken)).toBe(200);
    expect(await callApi("another-token")).toBe(403);
  });

  it("stays the same after a restart", async () => {
    await startMirror();
    const first = readToken();
    await stopMirror();
    await startMirror();

    expect(readToken().token).toBe(first.token);
    expect(readToken().createdAt).toBe(first.createdAt);
    expect(await callApi(first.token)).toBe(200);
  });

  it("is replaced when an earlier version saved it", async () => {
    // Earlier versions wrote that token to the log.
    const old = "a".repeat(64);
    fs.mkdirSync(path.dirname(tokenFile()), { recursive: true });
    fs.writeFileSync(tokenFile(), JSON.stringify({ token: old }));
    await startMirror();

    expect(readToken().token).not.toBe(old);
    expect(await callApi(old)).toBe(403);
  });

  it("from the configuration is used, and not kept once it is removed", async () => {
    await startMirror({ api: { token: "chosen-by-the-owner" } });
    expect(readToken().token).toBe("chosen-by-the-owner");
    expect(await callApi("chosen-by-the-owner")).toBe(200);
    await stopMirror();

    await startMirror();
    expect(await callApi("chosen-by-the-owner")).toBe(403);
    expect(await callApi(readToken().token)).toBe(200);
  });
});
