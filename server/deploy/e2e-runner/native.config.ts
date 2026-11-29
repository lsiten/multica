import type { E2EConfig } from "e2e";
import { defineEngine, ENGINE_SPI_VERSION } from "e2e/engine";

export default {
  timeout: 56000,
  targets: [{ name: "device", platform: "native", engine: defineEngine({ name: "multica-device", version: "1.0.0", spiVersion: ENGINE_SPI_VERSION }) }],
} satisfies E2EConfig;
