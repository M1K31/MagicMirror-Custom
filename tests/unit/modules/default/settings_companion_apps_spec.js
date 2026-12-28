const { JSDOM } = require("jsdom");

const HOST = "http://localhost:8200";
const saved = {};
let confirmed, notifications, settings;

/** @returns {Element} the list in the Ecosystem tab */
const list = () => document.getElementById("discovered-apps");
const button = (action) =>
  list().querySelector(`button[data-action="${action}"]`);

beforeEach(() => {
  const { window } = new JSDOM(
    '<div id="discovered-apps">Scanning</div><div class="qr-section"><div id="qr-code"></div></div>'
  );
  let definition;
  const globals = {
    document: window.document,
    confirm: (text) => confirmed.push(text) && true,
    MM: { getModules: () => ({ withClass: (name) => [name] }) },
    Log: { info: jest.fn() },
    Module: { register: (name, registered) => (definition = registered) }
  };
  for (const [name, value] of Object.entries(globals)) {
    saved[name] = global[name];
    global[name] = value;
  }
  jest.isolateModules(() =>
    require("../../../../modules/default/settings/settings")
  );
  confirmed = [];
  notifications = [];
  settings = {
    ...definition,
    sendNotification: (name, payload) => notifications.push({ name, payload })
  };
});

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) global[name] = value;
});

const show = (payload) =>
  settings.notificationReceived("ECOSYSTEM_APPS", payload);

describe("companion apps in Settings", () => {
  it("approves an app at the address shown, after asking", () => {
    show({ discovered: { openeye: { name: "OpenEye", host: HOST } } });
    button("approve").click();

    expect(list().textContent).toContain("Not approved");
    expect(confirmed[0]).toContain(HOST);
    expect(notifications).toEqual([
      {
        name: "ECOSYSTEM_APPROVE_APP",
        payload: { appId: "openeye", host: HOST }
      }
    ]);
  });

  it("does nothing if the question is answered with no", () => {
    global.confirm = () => false;
    show({
      discovered: { openeye: { host: HOST } },
      approved: { openeye: { host: HOST } }
    });
    button("approve").click();
    button("remove").click();

    expect(notifications).toEqual([]);
  });

  it("offers only to remove a connected app", () => {
    show({
      discovered: { openeye: { name: "OpenEye", host: HOST } },
      approved: { openeye: { host: HOST } },
      connected: { openeye: { host: HOST, paired: true } }
    });
    expect(list().textContent).toContain("Connected");
    expect(button("approve")).toBeNull();
    button("remove").click();

    expect(notifications).toEqual([
      { name: "ECOSYSTEM_REMOVE_APP", payload: { appId: "openeye" } }
    ]);
  });

  it("asks again for an app which is found at another address", () => {
    show({
      discovered: { openeye: { host: "http://192.0.2.7:8200" } },
      approved: { openeye: { host: HOST } },
      connected: { openeye: { host: HOST, paired: true } }
    });
    button("approve").click();

    expect(list().textContent).toContain("new address");
    expect(notifications[0].payload.host).toBe("http://192.0.2.7:8200");
  });

  it("shows names from the network as text", () => {
    show({ discovered: { openeye: { name: "<img src=x>", host: HOST } } });

    expect(list().querySelector("img")).toBeNull();
    expect(list().textContent).toContain("<img src=x>");
  });

  it("says so when there is nothing to show", () => {
    show({ discovered: {} });
    expect(list().textContent).toBe("No companion apps found yet.");

    global.MM = { getModules: () => ({ withClass: () => [] }) };
    show({ discovered: {} });
    expect(list().textContent).toContain("config.js");
  });

  it("does not hand the API token to an online service to draw the QR code", () => {
    settings.generateQRCode("localhost:8080", "mirror-token", "/api/v1");

    expect(document.querySelector(".qr-section").hidden).toBe(true);
    expect(document.documentElement.outerHTML).not.toContain("mirror-token");
  });
});
