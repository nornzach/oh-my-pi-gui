import { authProviders } from "../../catalog/src/compat/auth";
import { endpointTypes, providerEntries } from "../../catalog/src/compat/providers";
import { RUNNER_API_KINDS, servedKinds } from "../../catalog/src/types";
import { PROVIDER_CONFIG_APIS } from "../../coding-agent/src/config/provider-config-apis";

const providers = [
	...new Set([...Object.keys(providerEntries()), ...authProviders().map(provider => provider.id)]),
].sort();
const modelApis = [
	...new Set([...PROVIDER_CONFIG_APIS, ...Object.keys(RUNNER_API_KINDS).filter(api => api !== "web-search")]),
];
const providerEndpointTypes = Object.keys(endpointTypes()).sort();
const declarations = Object.entries({
	BUILTIN_PROVIDER_IDS: providers,
	CUSTOM_PROVIDER_APIS: PROVIDER_CONFIG_APIS,
	CUSTOM_MODEL_APIS: modelApis,
	PROVIDER_ENDPOINT_TYPES: providerEndpointTypes,
}).map(
	([name, values]) =>
		`export const ${name} = [\n${values.map(value => `\t${JSON.stringify(value)},`).join("\n")}\n] as const;\n`,
);
const kinds = modelApis.map(api => {
	const key = /^[a-zA-Z_$][\w$]*$/.test(api) ? api : JSON.stringify(api);
	return `\t${key}: ${JSON.stringify(servedKinds(api) ?? null).replaceAll(",", ", ")},`;
});
const output = `${declarations.join("\n")}\nexport const MODEL_API_KINDS: Readonly<Record<string, readonly string[] | null>> = {\n${kinds.join("\n")}\n};\n`;
const target = Bun.file(new URL("../src/shared/provider-contract.generated.ts", import.meta.url));
if (process.argv.includes("--check")) {
	if ((await target.text()) !== output)
		throw new Error("Update the desktop provider contract with bun scripts/sync-provider-contract.ts");
} else await Bun.write(target, output);
