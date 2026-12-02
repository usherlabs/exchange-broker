import CEXBroker from "../index";

/**
 * CLI Command wrapper to start the CEXBroker
 */
export async function startBrokerCommand(
	policyPath: string,
	port: number,
	whitelistIps: string[],
	verityProverUrl: string,
	unaryMarketOnly = false,
	bindHost?: string,
): Promise<CEXBroker> {
	const broker = new CEXBroker({}, policyPath, {
		port,
		whitelistIps,
		verityProverUrl,
		useVerity: !!verityProverUrl,
		unaryMarketOnly,
		bindHost,
	});
	try {
		broker.loadEnvConfig();
		await broker.run();
	} catch (error) {
		// The broker watches its policy file from construction; without a stop, a
		// refused start leaves the process running.
		await broker.stop().catch(() => undefined);
		throw error;
	}
	return broker;
}
