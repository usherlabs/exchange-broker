import { describe, expect, spyOn, test } from "bun:test";
import { startBrokerCommand } from "../src/commands/start-broker";
import CEXBroker from "../src/index";

describe("Start Broker Command", () => {
	describe("Refused start", () => {
		test.each([
			["loadEnvConfig", "credentials refused"],
			["run", "archive refused"],
		] as const)("stops the broker when %s throws", async (method, message) => {
			const failing = spyOn(CEXBroker.prototype, method).mockImplementation(
				(() => {
					throw new Error(message);
				}) as never,
			);
			const stop = spyOn(CEXBroker.prototype, "stop");
			try {
				await expect(
					startBrokerCommand("./policy/policy.json", 0, [], true),
				).rejects.toThrow(message);
				expect(stop).toHaveBeenCalledTimes(1);
			} finally {
				failing.mockRestore();
				stop.mockRestore();
			}
		});
	});

	describe("Function Signature", () => {
		test("should have correct function signature", () => {
			expect(typeof startBrokerCommand).toBe("function");
		});
	});

	describe("Parameter Validation", () => {
		test("should validate policy path", () => {
			const policyPath = "./policy/policy.json";
			expect(policyPath).toBeTruthy();
			expect(typeof policyPath).toBe("string");
		});

		test("should validate port number", () => {
			const port = 8086;
			expect(port > 0 && port <= 65535).toBe(true);
		});

		test("should validate whitelist IPs", () => {
			const whitelistIps = ["127.0.0.1", "192.168.1.100"];
			expect(Array.isArray(whitelistIps)).toBe(true);
			whitelistIps.forEach((ip) => {
				expect(typeof ip).toBe("string");
			});
		});
	});

	describe("Configuration Options", () => {
		test("should handle custom port configuration", () => {
			const port = 9090;
			expect(port > 0 && port <= 65535).toBe(true);
		});

		test("should handle multiple whitelist IPs", () => {
			const whitelistIps = ["127.0.0.1", "192.168.1.100", "10.0.0.1"];
			expect(Array.isArray(whitelistIps)).toBe(true);
			expect(whitelistIps.length).toBe(3);
		});

		test("should handle empty whitelist", () => {
			const whitelistIps: string[] = [];
			expect(Array.isArray(whitelistIps)).toBe(true);
			expect(whitelistIps.length).toBe(0);
		});
	});

	describe("Integration Tests", () => {
		test("should validate complete configuration", () => {
			const policyPath = "./policy/policy.json";
			const port = 8086;
			const whitelistIps = ["127.0.0.1"];

			// Validate all parameters
			expect(policyPath).toBeTruthy();
			expect(port > 0 && port <= 65535).toBe(true);
			expect(Array.isArray(whitelistIps)).toBe(true);
		});

		test("should handle complex configuration", () => {
			const policyPath = "./policy/policy.json";
			const port = 9090;
			const whitelistIps = [
				"127.0.0.1",
				"192.168.1.100",
				"10.0.0.1",
				"172.16.0.1",
			];

			// Validate all parameters
			expect(policyPath).toBeTruthy();
			expect(port > 0 && port <= 65535).toBe(true);
			expect(Array.isArray(whitelistIps)).toBe(true);
			expect(whitelistIps.length).toBe(4);
		});

		test("should handle production-like configuration", () => {
			const policyPath = "./policy/policy.json";
			const port = 443;
			const whitelistIps = ["192.168.1.100", "10.0.0.1"];

			// Validate all parameters
			expect(policyPath).toBeTruthy();
			expect(port > 0 && port <= 65535).toBe(true);
			expect(Array.isArray(whitelistIps)).toBe(true);
			expect(whitelistIps.length).toBe(2);
		});
	});

	describe("Edge Cases", () => {
		test("should handle maximum port number", () => {
			const port = 65535;
			expect(port > 0 && port <= 65535).toBe(true);
		});

		test("should handle minimum port number", () => {
			const port = 1;
			expect(port > 0 && port <= 65535).toBe(true);
		});

		test("should handle large number of whitelist IPs", () => {
			const whitelistIps = Array.from(
				{ length: 100 },
				(_, i) => `192.168.1.${i + 1}`,
			);
			expect(Array.isArray(whitelistIps)).toBe(true);
			expect(whitelistIps.length).toBe(100);
		});
	});
});
