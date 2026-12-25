/** The levels `LOG_LEVEL` accepts, from most to least verbose. */
export const LOG_LEVELS = [
	"trace",
	"debug",
	"info",
	"warn",
	"error",
	"fatal",
] as const;

export type LogLevelName = (typeof LOG_LEVELS)[number];

const DEFAULT_LOG_LEVEL: LogLevelName = "info";

/**
 * Turns the raw `LOG_LEVEL` value into a level. An unset or empty value means
 * `info`. An unknown value also means `info` and comes with a warning for the
 * caller to log. It never throws, because an application that imports this
 * package may use `LOG_LEVEL` for its own values.
 */
export function parseLogLevel(raw: string | undefined): {
	level: LogLevelName;
	warning?: string;
} {
	if (!raw) return { level: DEFAULT_LOG_LEVEL };

	const lowered = raw.toLowerCase();
	const level = LOG_LEVELS.find((name) => name === lowered);
	if (level) return { level };

	return {
		level: DEFAULT_LOG_LEVEL,
		warning: `Unknown LOG_LEVEL ${JSON.stringify(raw)}. Accepted levels: ${LOG_LEVELS.join(", ")}. Using ${DEFAULT_LOG_LEVEL}.`,
	};
}
