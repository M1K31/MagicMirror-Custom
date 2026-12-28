const {getHubAddress} = require("../../../js/ecosystem_address");

const LOCAL_HUB = "http://localhost:8500";

describe(
    "getHubAddress",
	() => {

		it.each([
            "127.0.0.1",
			"localhost",
			"127.0.1.1"
        ])(
            "registers %s as it is",
			(address) => {

				expect(getHubAddress(
                    address,
					LOCAL_HUB
                )).toBe(address);
			}
        );

		it(
            "writes the IPv6 address so that it fits in a URL",
			() => {

				const address = getHubAddress(
                    "::1",
					"http://[::1]:8500"
                );
				expect(new URL(`http://${address}:8080`).hostname).toBe("[::1]");
			}
        );

		it.each([
            "0.0.0.0",
			"::",
			"",
			undefined,
			"192.168.1.20",
			"127.example.com"
        ])(
            "keeps the default for %s",
			(address) => {

				expect(getHubAddress(
                    address,
					LOCAL_HUB
                )).toBeNull();
			}
        );

		it.each([
            "http://192.168.1.10:8500",
			"http://hub.example.com",
			"not a url",
			undefined
        ])(
            "keeps the default when the Hub is at %s",
			(registryUrl) => {

				expect(getHubAddress(
                    "127.0.0.1",
					registryUrl
                )).toBeNull();
			}
        );

	}
);
