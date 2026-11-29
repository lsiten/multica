import type { E2EConfig } from "e2e";
import { web } from "@e2e-dev/web";

const target = process.env["MULTICA_TEST_URL"];

export default {
  targets: [
    {
      engine: web(),
      app: target
        ? { url: target }
        : {
            url: "http://127.0.0.1:17771",
            command: { executable: "node", args: ["fixture.mjs"] },
          },
    },
  ],
} satisfies E2EConfig;
