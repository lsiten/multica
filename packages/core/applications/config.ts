import { parseApplicationArguments, parseApplicationEnvironment } from "./display";
import { applicationConfigSchema, defaultApplicationConfig, type ApplicationConfig } from "./schema";

export interface PreparationDraft {
  program: string;
  arguments: string;
  timeout: number;
}
export const applicationTemplates = {
  node: { program: "npm", args: ["run", "dev", "--", "--host", "0.0.0.0"], port: 3000, path: "/" },
  python: { program: "python", args: ["-m", "http.server", "8000"], port: 8000, path: "/" },
  go: { program: "go", args: ["run", "."], port: 8080, path: "/health" },
} as const;

export function buildApplicationConfig(input: {
  kind: "service" | "composition";
  config: ApplicationConfig;
  program: string;
  argumentsText: string;
  prepare: PreparationDraft[];
  environmentText: string;
  localEnvText: string;
}): ApplicationConfig {
  const { kind, config, program, argumentsText, prepare, environmentText, localEnvText } = input;
  if (kind === "composition") return defaultApplicationConfig();
  const managed = config.mode === "managed";
  if (
    config.mode === "unknown" ||
    (managed && (!program.trim() || !config.resource_id || prepare.some((row) => !row.program.trim()))) ||
    (!managed && !config.port)
  )
    throw new Error("Invalid application configuration");
  return applicationConfigSchema.parse({
    ...config,
    command: managed ? [program.trim(), ...parseApplicationArguments(argumentsText)] : [],
    prepare: managed
      ? prepare.map((step) => ({
          args: [step.program.trim(), ...parseApplicationArguments(step.arguments)],
          timeout_seconds: step.timeout,
        }))
      : [],
    environment: managed ? parseApplicationEnvironment(environmentText) : {},
    local_env: managed ? parseApplicationEnvironment(localEnvText) : {},
    restart: managed ? config.restart : { ...config.restart, enabled: false, restore: false },
    connections: managed ? config.connections : [],
  });
}
