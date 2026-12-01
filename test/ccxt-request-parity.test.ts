import { describe, expect, setSystemTime, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	CAPTURE_TIME,
	CAPTURED_CCXT_VERSION,
	type Capture,
	captureRequests,
} from "./ccxt-request-capture";
import { captureStreams } from "./ccxt-stream-capture";

const FIXTURES = join(import.meta.dir, "fixtures/ccxt-requests");
const BASELINE = join(FIXTURES, "baseline.json");
const REVIEWED = join(FIXTURES, "reviewed-differences.json");
const STREAM_BASELINE = join(FIXTURES, "stream-baseline.json");
const STREAM_REVIEWED = join(FIXTURES, "stream-reviewed-differences.json");

type ReviewedDifference = { reason: string; after: unknown };

/** Cases whose request or outcome is neither the baseline nor a reviewed difference. */
export function unreviewedDifferences(
	baseline: Record<string, unknown>,
	actual: Record<string, unknown>,
	reviewed: Record<string, ReviewedDifference>,
): string[] {
	const names = new Set([...Object.keys(baseline), ...Object.keys(actual)]);
	return [...names].sort().filter((name) => {
		const after = JSON.stringify(actual[name]);
		return (
			after !== JSON.stringify(baseline[name]) &&
			(reviewed[name] === undefined ||
				after !== JSON.stringify(reviewed[name].after))
		);
	});
}

describe("requests across a CCXT upgrade", () => {
	test("match the recorded baseline or a reviewed difference", async () => {
		setSystemTime(CAPTURE_TIME);
		let actual: Capture;
		try {
			actual = await captureRequests();
		} finally {
			setSystemTime();
		}
		const output = process.env.CCXT_REQUEST_CAPTURE_OUT;
		if (output) {
			writeFileSync(
				output,
				`${JSON.stringify({ ccxt: CAPTURED_CCXT_VERSION, capture: actual }, null, "\t")}\n`,
			);
		}
		const baseline = JSON.parse(readFileSync(BASELINE, "utf8")) as {
			capture: Capture;
		};
		const reviewed = existsSync(REVIEWED)
			? (JSON.parse(readFileSync(REVIEWED, "utf8")) as Record<
					string,
					ReviewedDifference
				>)
			: {};
		expect(unreviewedDifferences(baseline.capture, actual, reviewed)).toEqual(
			[],
		);
	}, 60_000);

	test("streams match the recorded baseline or a reviewed difference", async () => {
		const actual = await captureStreams();
		const output = process.env.CCXT_STREAM_CAPTURE_OUT;
		if (output) {
			writeFileSync(output, `${JSON.stringify(actual, null, "\t")}\n`);
		}
		const read = (path: string) =>
			existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
		expect(
			unreviewedDifferences(
				read(STREAM_BASELINE),
				actual,
				read(STREAM_REVIEWED),
			),
		).toEqual([]);
	}, 120_000);

	test("names the venue and action of an unreviewed difference", () => {
		const before = { "okx/withdraw.ETH": { outcome: "ok", requests: [] } };
		const after = { "okx/withdraw.ETH": { outcome: "grpc:13", requests: [] } };
		expect(unreviewedDifferences(before, after, {})).toEqual([
			"okx/withdraw.ETH",
		]);
		expect(
			unreviewedDifferences(before, after, {
				"okx/withdraw.ETH": { reason: "r", after: after["okx/withdraw.ETH"] },
			}),
		).toEqual([]);
		expect(unreviewedDifferences(before, {}, {})).toEqual(["okx/withdraw.ETH"]);
	});
});
