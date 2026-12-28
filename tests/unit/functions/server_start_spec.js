const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

jest.mock(
    "logger",
    () => ({info: jest.fn(),
		log: jest.fn(),
		warn: jest.fn(),
		error: jest.fn(),
		debug: jest.fn()}),
    {virtual: true}
);

const listen = (server) => new Promise((resolve) => server.listen(
    0,
	"127.0.0.1",
	() => resolve(server.address().port)
));

describe(
    "a mirror which only answers on this computer",
	() => {

		const saved = {};
		let folder, hub, registered, server, base;

		beforeAll(async () => {

			folder = fs.mkdtempSync(path.join(
                os.tmpdir(),
				"mm-start-"
            ));
			registered = new Promise((resolve) => {

				hub = http.createServer((req, res) => {

					let body = "";
					req.on(
                        "data",
						(chunk) => body += chunk
                    );
					req.on(
                        "end",
						() => {

							res.setHeader(
                                "Content-Type",
								"application/json"
                            );
							res.end(req.url === "/services"
								? "[]"
								: JSON.stringify({status: "healthy"}));
							if (req.method === "POST" && req.url === "/register") resolve(JSON.parse(body));
						}
                    );
				});
			});
			const hubPort = await listen(hub);
			const probe = http.createServer();
			const port = await listen(probe);
			await new Promise((resolve) => probe.close(resolve));

			const env = {MM_DATA_DIR: folder,
				MM_PORT: String(port),
				ECOSYSTEM_REGISTRY_URL: `http://127.0.0.1:${hubPort}`};
			for (const [
                name,
				value
            ] of Object.entries(env)) {

				saved[name] = process.env[name];
				process.env[name] = value;
			}
			fs.mkdirSync(
                path.join(
                    folder,
                    "config"
                ),
                {recursive: true}
            );
			global.root_path = path.resolve(
                __dirname,
				"../../.."
            );
			global.version = "test";

			const Server = require("../../../js/server");
			server = new Server({address: "127.0.0.1",
				port,
				ipWhitelist: [],
				httpHeaders: {},
				modules: []});
			await server.open();
			base = `http://127.0.0.1:${port}`;
		});

		afterAll(async () => {

			if (server) await server.close();
			hub.closeAllConnections();
			await new Promise((resolve) => hub.close(resolve));
			for (const [
                name,
				value
            ] of Object.entries(saved)) {

				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			fs.rmSync(
                folder,
				{recursive: true,
					force: true}
            );
		});

		it(
            "accepts the token which Settings shows",
			async () => {

				const {token} = JSON.parse(fs.readFileSync(
                    path.join(
                        folder,
                        "config",
                        ".api_token"
                    ),
                    "utf8"
                ));
				const status = async (value) => (await fetch(
                    `${base}/api/v1/info`,
					{headers: {Authorization: `Bearer ${value}`}}
                )).status;

				expect(await status(token)).toBe(200);
				expect(await status(`${token}x`)).toBe(403);
			}
        );

		it(
            "gives the Hub an address which answers",
			async () => {

				const {host, port, "health_endpoint": health} = await registered;

				expect(host).toBe("127.0.0.1");
				expect((await fetch(`http://${host}:${port}${health}`)).status).toBe(200);
			}
        );

	}
);
