#!/usr/bin/env node
// CLI wrapper for the blue-green read-isolation logic in
// packages/relaton-api/src/lib/flip.ts — run with:
//   node --experimental-strip-types scripts/d1_flip.ts <mode>
// (see that file for the modes and the state machine)
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  arm,
  getStatus,
  promote,
  renderConfig,
  setState,
  type CfEnv,
  type FlipIo,
} from "../packages/relaton-api/src/lib/flip.ts";

const io: FlipIo = { readFileSync, writeFileSync };
const env: CfEnv = process.env;

async function main(argv: string[]): Promise<void> {
  const [mode, ...rest] = argv;
  switch (mode) {
    case "status": {
      console.log(JSON.stringify(await getStatus({}, env), null, 2));
      break;
    }
    case "promote": {
      const requireArmed = rest.includes("--require-armed");
      const r = await promote({ requireArmed }, env);
      for (const [k, v] of Object.entries(r)) console.log(`${k}=${v}`);
      break;
    }
    case "arm": {
      const r = await arm({}, env);
      console.log(
        `armed: ${r.flavors} flavors, shadow ${r.shadow_total} records vs live ${r.live_total}`,
      );
      break;
    }
    case "resume": {
      await setState("armed", {}, env);
      console.log("bluegreen=armed");
      break;
    }
    case "arming": {
      // Begin populating the shadow: full sweeps land dark, readers stay
      // on live, promotions stay refused until `arm` verifies convergence.
      await setState("arming", {}, env);
      console.log("bluegreen=arming");
      break;
    }
    case "degrade": {
      await setState("degraded", {}, env);
      console.log("bluegreen=degraded");
      break;
    }
    case "config": {
      const flags = rest.filter((a) => a.startsWith("--"));
      const paths = rest.filter((a) => !a.startsWith("--"));
      const [src, dst] = paths;
      if (!src || !dst) throw new Error("usage: config <src> <dst> [--shadow]");
      const lane = await renderConfig(src, dst, { shadow: flags.includes("--shadow"), io }, env);
      console.log(`config targets ${lane.config_target} (live=${lane.live_name}, ${lane.bluegreen})`);
      break;
    }
    default:
      console.error(`unknown mode: ${mode ?? "(none)"}`);
      process.exitCode = 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    // Never construct a token-derived string: if the token appears in a
    // message, the branch prints a static redaction instead. Error
    // messages themselves stay free of env-derived values (see flip.ts).
    const token = process.env.CLOUDFLARE_API_TOKEN;
    const text = err instanceof Error ? err.message : String(err);
    if (token && text.includes(token)) {
      console.error("<redacted: the message carried the API token>");
    } else {
      console.error(text);
    }
    process.exitCode = 1;
  });
}
