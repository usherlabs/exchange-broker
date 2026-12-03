import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as grpc from "@grpc/grpc-js";
import CEXBroker from "../src/index";

function policyCopy(): { dir: string; path: string } {
	const dir = mkdtempSync(join(tmpdir(), "policy-reload-"));
	const path = join(dir, "policy.json");
	copyFileSync("./policy/policy.json", path);
	return { dir, path };
}

function touch(path: string): void {
	const later = new Date(Date.now() + 60_000);
	utimesSync(path, later, later);
}

describe("Policy reload", () => {
	let broker: CEXBroker | undefined;
	let dir: string | undefined;

	afterEach(async () => {
		await broker?.stop().catch(() => undefined);
		broker = undefined;
		if (dir) rmSync(dir, { recursive: true, force: true });
		dir = undefined;
	});

	test("stops the broker when the restart cannot bind", async () => {
		const policy = policyCopy();
		dir = policy.dir;
		let fatal: (error: unknown) => void = () => undefined;
		const fatalCalled = new Promise<unknown>((resolve) => {
			fatal = resolve;
		});
		broker = new CEXBroker({}, policy.path, {
			port: 0,
			bindHost: "127.0.0.1",
			onFatalError: (error) => fatal(error),
		});
		await broker.run();

		const bind = spyOn(grpc.Server.prototype, "bindAsync").mockImplementation(((
			_address: string,
			_credentials: unknown,
			callback: (error: Error | null, port: number) => void,
		) => {
			callback(new Error("address in use"), -1);
		}) as never);
		const stop = spyOn(broker, "stop");
		try {
			touch(policy.path);
			const error = await fatalCalled;
			expect(String(error)).toContain("address in use");
			expect(stop).toHaveBeenCalledTimes(1);
		} finally {
			bind.mockRestore();
			stop.mockRestore();
		}
	}, 10_000);

	test("keeps serving after a restart that binds", async () => {
		const policy = policyCopy();
		dir = policy.dir;
		let fatalCalls = 0;
		broker = new CEXBroker({}, policy.path, {
			port: 0,
			bindHost: "127.0.0.1",
			onFatalError: () => {
				fatalCalls += 1;
			},
		});
		await broker.run();
		const run = spyOn(broker, "run");
		const stop = spyOn(broker, "stop");
		try {
			touch(policy.path);
			const deadline = Date.now() + 5_000;
			while (run.mock.calls.length === 0 && Date.now() < deadline) {
				await Bun.sleep(100);
			}
			expect(run).toHaveBeenCalledTimes(1);
			await run.mock.results[0]?.value;
			expect(stop).not.toHaveBeenCalled();
			expect(fatalCalls).toBe(0);
		} finally {
			run.mockRestore();
			stop.mockRestore();
		}
	}, 10_000);
});
