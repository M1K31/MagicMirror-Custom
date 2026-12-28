const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

jest.mock(
  "logger",
  () => ({
    info: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn()
  }),
  { virtual: true }
);

describe("saveApiToken", () => {
  let folder;

  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), "mm-token-"));
  });

  afterEach(() => {
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it("saves the token without logging it", () => {
    const Log = require("logger");
    const { generateToken, saveApiToken } = require("../../../js/api");
    const token = generateToken();
    const file = path.join(folder, ".api_token");

    saveApiToken(file, { token, host: "localhost:8080" });

    expect(JSON.parse(fs.readFileSync(file, "utf8")).token).toBe(token);
    const logged = Object.values(Log).flatMap((fn) => fn.mock.calls);
    expect(JSON.stringify(logged)).not.toContain(token);
  });

  (process.platform === "win32" ? it.skip : it)(
    "closes a token file that others could read",
    () => {
      const { saveApiToken } = require("../../../js/api");
      const file = path.join(folder, ".api_token");
      fs.writeFileSync(file, "{}", { mode: 0o644 });

      saveApiToken(file, { token: "t" });

      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
  );
});
