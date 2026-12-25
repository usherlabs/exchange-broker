import { openTelemetryPlugin } from "@loglayer/plugin-opentelemetry";
import { OpenTelemetryTransport } from "@loglayer/transport-opentelemetry";
import { TsLogTransport } from "@loglayer/transport-tslog";
import { LogLayer } from "loglayer";
import { serializeError } from "serialize-error";
import { Logger } from "tslog";
import { type LogLevelName, parseLogLevel } from "./log-level";

// tslog numbers its levels; 0 is its "silly" level, which the broker never uses.
const TSLOG_MIN_LEVELS: Record<LogLevelName, number> = {
	trace: 1,
	debug: 2,
	info: 3,
	warn: 4,
	error: 5,
	fatal: 6,
};

const { level: logLevel, warning: logLevelWarning } = parseLogLevel(
	process.env.LOG_LEVEL,
);

const tslogLogger = new Logger({
	type: process.env.NODE_ENV === "production" ? "json" : "pretty",
	stylePrettyLogs: process.env.NODE_ENV !== "production",
	minLevel: TSLOG_MIN_LEVELS[logLevel],
});

const baseLogger = new LogLayer({
	transport: [new TsLogTransport({ id: "tslog", logger: tslogLogger })],
	plugins: [openTelemetryPlugin()],
	errorSerializer: serializeError,
});

const OTEL_TRANSPORT_ID = "otel";

export function attachOtelLogTransport(): void {
	baseLogger.addTransport(
		new OpenTelemetryTransport({
			id: OTEL_TRANSPORT_ID,
			enabled: process.env.NODE_ENV !== "test",
		}),
	);
}

export function detachOtelLogTransport(): void {
	baseLogger.removeTransport(OTEL_TRANSPORT_ID);
}

// LogLayer filters before any transport, so this also covers OpenTelemetry logs.
baseLogger.setLevel(logLevel);

if (logLevelWarning) {
	baseLogger.warn(logLevelWarning);
}

// Preserve broad call-site compatibility during migration from tslog to LogLayer.
const log = baseLogger as unknown as {
	trace: (...args: unknown[]) => void;
	debug: (...args: unknown[]) => void;
	info: (...args: unknown[]) => void;
	warn: (...args: unknown[]) => void;
	error: (...args: unknown[]) => void;
	fatal: (...args: unknown[]) => void;
	withMetadata: LogLayer["withMetadata"];
};

export { log };
