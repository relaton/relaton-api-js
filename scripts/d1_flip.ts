#!/usr/bin/env node
// CLI wrapper for the blue-green read-isolation logic in
// packages/relaton-api/src/lib/flip.ts — run with:
//   node --experimental-strip-types scripts/d1_flip.ts <mode>
// (see that file for the modes and the state machine)
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import { hostname } from "node:os";
import {
  arm,
  deployWorker,
  diff,
  parseArmWaivers,
  getStatus,
  probe,
  promote,
  renderConfig,
  setState,
  StaleCheckoutError,
  type CfEnv,
  type DeployFn,
  type FlipIo,
  type WriteOpts,
} from "../packages/relaton-api/src/lib/flip.ts";

const io: FlipIo = { readFileSync, writeFileSync };
const env: CfEnv = process.env;
const srcPath = "wrangler.jsonc";
/** scripts/lane_run.sh tries again from a fresh checkout on this exit code. */
const STALE_CHECKOUT_EXIT_CODE = 3;
const dstPath = "wrangler.flip-deploy.jsonc";

/** State changes ship as a wrangler deploy of the patched config. */
const deploy: DeployFn = (configPath) =>
  new Promise((resolve, reject) => {
    const child = spawn("npx", ["wrangler", "deploy", "--config", configPath], {
      stdio: "inherit",
    });
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`wrangler deploy exited ${code}`));
    });
    child.on("error", reject);
  });

function checkoutSha(): string | undefined {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return undefined;
  }
}

function lockOwner(): string {
  const owner = process.env.GITHUB_RUN_ID
    ? `gha:${process.env.GITHUB_RUN_ID}:${process.env.GITHUB_JOB ?? "job"}`
    : `local:${hostname()}`;
  return owner.replace(/[^A-Za-z0-9:._-]/g, "_");
}

function writeOpts(): WriteOpts {
  return {
    deploy,
    io,
    srcPath,
    dstPath,
    lockOwner: lockOwner(),
    localSha: checkoutSha(),
    log: (line) => console.error(line),
  };
}

async function main(argv: string[]): Promise<void> {
  const [mode, ...rest] = argv;
  switch (mode) {
    case "status": {
      console.log(JSON.stringify(await getStatus({}, env), null, 2));
      break;
    }
    case "diff": {
      console.log(JSON.stringify(await diff({}, env), null, 2));
      break;
    }
    case "probe": {
      const keys = rest.map((k) => k.trim()).filter(Boolean);
      if (!keys.length) throw new Error("usage: probe <key>...");
      console.log(JSON.stringify(await probe(keys, {}, env), null, 2));
      break;
    }
    case "promote": {
      const requireArmed = rest.includes("--require-armed");
      const r = await promote({ requireArmed, ...writeOpts() }, env);
      for (const [k, v] of Object.entries(r)) console.log(`${k}=${v}`);
      break;
    }
    case "arm": {
      const waiveAt = rest.indexOf("--waive");
      const waiveSpec = waiveAt >= 0 ? rest[waiveAt + 1] : undefined;
      if (waiveAt >= 0 && !waiveSpec) throw new Error("usage: arm [--waive flavor[:table],...]");
      const waive = waiveSpec ? parseArmWaivers(waiveSpec) : [];
      const r = await arm({ waive, ...writeOpts() }, env);
      for (const d of r.waived) {
        console.log(`waived: ${d.table} ${d.flavor} ${d.dark}/${d.live}`);
      }
      console.log(
        `armed: ${r.flavors} flavors, shadow ${r.shadow_total} records vs live ${r.live_total}`,
      );
      break;
    }
    case "resume": {
      await setState("armed", writeOpts(), env);
      console.log("bluegreen=armed");
      break;
    }
    case "arming": {
      // Begin populating the shadow: full sweeps land dark, readers stay
      // on live, promotions stay refused until `arm` verifies coverage.
      await setState("arming", writeOpts(), env);
      console.log("bluegreen=arming");
      break;
    }
    case "degrade": {
      await setState("degraded", { ...writeOpts(), anyCommit: true }, env);
      console.log("bluegreen=degraded");
      break;
    }
    case "off": {
      // Single-database mode on the database the binding already names. After
      // a reclaim promotion this keeps full waves landing in the fresh live
      // database instead of the old one, which stays dark for rollback.
      await setState("off", writeOpts(), env);
      console.log("bluegreen=off");
      break;
    }
    case "deploy": {
      const [src, dst] = rest;
      if (!src || !dst) throw new Error("usage: deploy <src> <dst>");
      const lane = await deployWorker({ ...writeOpts(), srcPath: src, dstPath: dst }, env);
      console.log(`deployed with live=${lane.live_name} bluegreen=${lane.bluegreen}`);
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
    process.exitCode = err instanceof StaleCheckoutError ? STALE_CHECKOUT_EXIT_CODE : 1;
  });
}
