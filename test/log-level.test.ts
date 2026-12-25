import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { LOG_LEVELS, parseLogLevel } from "../src/helpers/log-level";

const repositoryRoot = join(import.meta.dir, "..");

// Runs in a child process so that the real logger reads a fresh LOG_LEVEL. It
// logs one line at every level and reports what reached each output.
const PROBE = `
const { Logger } = await import("tslog");
let tslogMinLevel;
const fatal = Logger.prototype.fatal;
Logger.prototype.fatal = function (...args) {
	tslogMinLevel = this.settings.minLevel;
	return fatal.apply(this, args);
};

const { logs } = await import("@opentelemetry/api-logs");
const { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } =
	await import("@opentelemetry/sdk-logs");
const exporter = new InMemoryLogRecordExporter();
logs.setGlobalLoggerProvider(
	new LoggerProvider({ processors: [new SimpleLogRecordProcessor(exporter)] }),
);

const { log, attachOtelLogTransport } = await import("./src/helpers/logger");
attachOtelLogTransport();
for (const level of ${JSON.stringify(LOG_LEVELS)}) log[level]("probe " + level);

const otel = exporter.getFinishedLogRecords().map((record) => record.body);
process.stdout.write("RESULT " + JSON.stringify({ tslogMinLevel, otel }) + "\\n");
`;

function startLogger(logLevel: string | undefined) {
	// "production" selects JSON output and enables the OpenTelemetry transport.
	const env: Record<string, string | undefined> = {
		...process.env,
		NODE_ENV: "production",
		LOG_LEVEL: logLevel,
	};
	if (logLevel === undefined) delete env.LOG_LEVEL;

	const child = Bun.spawnSync({
		cmd: [process.execPath, "--no-env-file", "-e", PROBE],
		cwd: repositoryRoot,
		env,
		stdout: "pipe",
		stderr: "pipe",
	});
	expect(child.stderr.toString()).toBe("");
	expect(child.exitCode).toBe(0);

	const lines = child.stdout.toString().trim().split("\n");
	const result = JSON.parse(lines.pop()?.replace(/^RESULT /, "") ?? "") as {
		tslogMinLevel: number;
		otel: string[];
	};
	const written = lines.map((line) => {
		const record = JSON.parse(line);
		return {
			level: record._meta.logLevelName.toLowerCase() as string,
			message: record["0"] as string,
		};
	});
	const probes = written.filter(({ message }) => message.startsWith("probe "));

	return {
		tslogMinLevel: result.tslogMinLevel,
		otelLevels: result.otel.map((body) => body.replace(/^probe /, "")),
		writtenLevels: probes.map(({ level }) => level),
		otherLines: written.filter(({ message }) => !message.startsWith("probe ")),
	};
}

describe("parseLogLevel", () => {
	test.each([...LOG_LEVELS])("accepts %s in any letter case", (level) => {
		const mixed = level.charAt(0).toUpperCase() + level.slice(1);
		for (const raw of [level, level.toUpperCase(), mixed]) {
			expect(parseLogLevel(raw)).toEqual({ level });
		}
	});

	test.each([undefined, ""])("uses info without a warning for %p", (raw) => {
		expect(parseLogLevel(raw)).toEqual({ level: "info" });
	});

	test.each([
		"verbose",
		"silly",
		"warning",
		" warn",
		"3",
		"toString",
	])("uses info and warns for the unknown value %p", (raw) => {
		const { level, warning } = parseLogLevel(raw);
		expect(level).toBe("info");
		expect(warning).toContain(JSON.stringify(raw));
		expect(warning).toContain("trace, debug, info, warn, error, fatal");
	});
});

describe("broker logger", () => {
	test.each([
		["TRACE", 1, ["trace", "debug", "info", "warn", "error", "fatal"]],
		["Debug", 2, ["debug", "info", "warn", "error", "fatal"]],
		["info", 3, ["info", "warn", "error", "fatal"]],
		["WARN", 4, ["warn", "error", "fatal"]],
		["Error", 5, ["error", "fatal"]],
		["fatal", 6, ["fatal"]],
	])("writes only the selected level and above with LOG_LEVEL=%s", (raw, tslogMinLevel, levels) => {
		const output = startLogger(raw);
		expect(output.writtenLevels).toEqual(levels);
		expect(output.otelLevels).toEqual(levels);
		expect(output.tslogMinLevel).toBe(tslogMinLevel);
		expect(output.otherLines).toEqual([]);
	});

	test.each([
		undefined,
		"",
	])("writes info and not debug when LOG_LEVEL is %p", (raw) => {
		const output = startLogger(raw);
		expect(output.writtenLevels).toEqual(["info", "warn", "error", "fatal"]);
		expect(output.otelLevels).toEqual(["info", "warn", "error", "fatal"]);
		expect(output.otherLines).toEqual([]);
	});

	test("warns once about an unknown level and uses info", () => {
		const output = startLogger("verbose");
		expect(output.otherLines).toEqual([
			{
				level: "warn",
				message:
					'Unknown LOG_LEVEL "verbose". Accepted levels: trace, debug, info, warn, error, fatal. Using info.',
			},
		]);
		expect(output.writtenLevels).toEqual(["info", "warn", "error", "fatal"]);
		expect(output.otelLevels).toEqual(["info", "warn", "error", "fatal"]);
		expect(output.tslogMinLevel).toBe(3);
	});
});
