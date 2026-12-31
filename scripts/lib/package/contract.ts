import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const CONTRACT_PROTO_SHA256 =
	"4a3f0c5f757c9993445db885437e01490a25456c0a1428e4fec70db76a5d356b";
export const EVIDENCE_SCHEMA_IDS = [
	"cex-trading-fee-evidence/v1",
	"cex-market-rule-evidence/v1",
	"cex-transfer-network-evidence/v1",
	"cex-broker-action-batch/v1",
	"cex-broker-action-validation/v1",
	"venue-deposit/v1",
];
export const CONTRACT_SOURCE_PATHS = [
	"src/index.ts",
	"src/proto/node.proto",
	"src/proto/node.descriptor.ts",
	"src/helpers/constants.ts",
	"src/helpers/venue-evidence.ts",
	"src/helpers/broker-execution-archive/redact.ts",
	"src/helpers/grpc/status.ts",
	"src/schemas/action-evidence.ts",
	"src/schemas/action-payloads.ts",
	"src/schemas/prepared-deposit.ts",
	"src/handlers/execute-action/batch.ts",
	"src/handlers/execute-action/context.ts",
	"src/handlers/execute-action/handler.ts",
	"src/handlers/execute-action/index.ts",
	"src/handlers/execute-action/registry.ts",
	"src/handlers/execute-action/venue-evidence.ts",
	"src/handlers/execute-action/pass-through.ts",
	"src/handlers/execute-action/prepare-deposit.ts",
	"src/helpers/deposit-venues/index.ts",
	"src/helpers/deposit-venues/registered.ts",
	"src/handlers/execute-action/validate.ts",
	"src/helpers/action-validation.ts",
	"src/helpers/order-time-in-force.ts",
	"src/helpers/client-order-lookup.ts",
	"src/helpers/travel-rule.ts",
	"src/handlers/execute-action/orders.ts",
];
export const REQUIRED_PACKAGE_PATHS = [
	"dist/index.js",
	"dist/index.d.ts",
	"dist/commands/cli.js",
	"dist/commands/cli.d.ts",
	"dist/helpers/constants.d.ts",
	"dist/server.d.ts",
	"dist/types.d.ts",
	"dist/schemas/action-payloads.d.ts",
	"dist/schemas/action-evidence.d.ts",
	"dist/schemas/prepared-deposit.d.ts",
	"dist/proto/node.proto",
	"dist/proto/node.descriptor.ts",
	"dist/proto/node.descriptor.js",
	"dist/proto/node.descriptor.d.ts",
	"dist/proto/node.d.ts",
	"dist/proto/cex_broker/Action.d.ts",
	"dist/proto/cex_broker/ActionRequest.d.ts",
	"dist/proto/cex_broker/ActionResponse.d.ts",
	"dist/build-metadata.json",
];

export function sha256(contents: string | Buffer): string {
	return createHash("sha256").update(contents).digest("hex");
}

export function contractSourceHashes(root: string): Record<string, string> {
	return Object.fromEntries(
		CONTRACT_SOURCE_PATHS.map((path) => [
			path,
			sha256(readFileSync(join(root, path))),
		]),
	);
}
