import { describe, expect, test } from "bun:test";
import { Array as Arr, Option } from "effect";
import {
  MAPLE_PRODUCTION_REGIONS,
  allMapleProductionHosts,
  defaultMapleRegionFrom,
  mapleAddressesFrom,
  mapleHostsOf,
  maybeMapleRegionFrom,
  scrubMapleSecrets,
} from "../src/core/maple";
import { mapleIdentity } from "../src/identity";
import { MAPLE_ORIGINS, MAPLE_REGIONS } from "../src/regions";
import { MAPLE_ALLOWED_HOSTS, MAPLE_WORKER_MANIFEST, MAX_WORKER_ALLOWED_HOSTS, isAllowedMapleHost, isPublicWorkerHostname } from "../src/worker-manifest";

const FORBIDDEN_MANIFEST_KEYS = ["bindings", "scriptName", "entrypoint", "readinessPath", "additionalModules"] as const;
const IMPORT_SPECIFIER_PATTERN = /(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g;
const COMMENT_PATTERN = /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;

const stripComments = (source: string): string => source.replaceAll(COMMENT_PATTERN, "");

const importSpecifiersOf = (source: string): ReadonlyArray<string> => {
  const specifiers: Array<string> = [];
  for (const match of stripComments(source).matchAll(IMPORT_SPECIFIER_PATTERN)) {
    const maybeSpecifier = Arr.get(match, 1);
    if (Option.isSome(maybeSpecifier)) specifiers.push(maybeSpecifier.value);
  }
  return specifiers;
};

describe("MAPLE_WORKER_MANIFEST", () => {
  test("declares the locked Dynamic Worker manifest strictly from Maple's US and EU production regions", () => {
    const expectedHosts = ["api.maple.dev", "app.maple.dev", "ingest.maple.dev", "api.eu.maple.dev", "app.eu.maple.dev", "ingest.eu.maple.dev"] as const;

    expect(MAPLE_PRODUCTION_REGIONS).toEqual(["us", "eu"]);
    expect(allMapleProductionHosts()).toEqual(expectedHosts);
    expect(MAPLE_ALLOWED_HOSTS).toEqual(expectedHosts);
    expect(MAPLE_WORKER_MANIFEST).toEqual({
      connector: mapleIdentity.system,
      mainModule: "dist/worker.mjs",
      compatibilityDate: "2026-01-01",
      allowedHosts: expectedHosts,
      allowDynamicConnectionHost: false,
    });
    expect(MAPLE_WORKER_MANIFEST.compatibilityDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    for (const forbidden of FORBIDDEN_MANIFEST_KEYS) {
      expect(Object.hasOwn(MAPLE_WORKER_MANIFEST, forbidden)).toBe(false);
    }
  });

  test("covers every US and EU Maple host in src/regions.ts and rejects arbitrary, wildcard, local, IP, and malformed hosts", () => {
    const hosts = MAPLE_WORKER_MANIFEST.allowedHosts;
    expect(hosts.length).toBe(6);
    expect(hosts.length).toBeLessThanOrEqual(MAX_WORKER_ALLOWED_HOSTS);
    expect(new Set(hosts).size).toBe(hosts.length);
    for (const host of hosts) {
      expect(isPublicWorkerHostname(host)).toBe(true);
      expect(isAllowedMapleHost(host)).toBe(true);
      expect(host.includes("*")).toBe(false);
    }

    // Exact parity with every URL declared in src/regions.ts and src/identity.ts.
    const regionHosts = [
      new URL(MAPLE_REGIONS.us.api).hostname,
      new URL(MAPLE_REGIONS.us.app).hostname,
      new URL(MAPLE_REGIONS.us.ingest).hostname,
      new URL(MAPLE_REGIONS.eu.api).hostname,
      new URL(MAPLE_REGIONS.eu.app).hostname,
      new URL(MAPLE_REGIONS.eu.ingest).hostname,
    ] as const;
    expect(hosts).toEqual(regionHosts);
    for (const origin of MAPLE_ORIGINS) {
      expect(isAllowedMapleHost(new URL(origin).hostname)).toBe(true);
    }
    expect(isAllowedMapleHost(mapleIdentity.signIn.declaration.signInHost)).toBe(true);

    // Public non-Maple hosts pass strict DNS syntax checks but are rejected by Maple's egress allowlist.
    for (const nonMaplePublic of ["evil.example.com", "maple.dev", "staging.maple.dev", "api.ap.maple.dev", "sub.api.maple.dev"]) {
      expect(isPublicWorkerHostname(nonMaplePublic)).toBe(true);
      expect(isAllowedMapleHost(nonMaplePublic)).toBe(false);
    }

    // Invalid hostnames, wildcards, loopback/private IPs, local domains, schemes, ports, paths, and whitespace fail both checks.
    for (const invalidHost of [
      "",
      " ",
      " api.maple.dev",
      "api.maple.dev ",
      "API.MAPLE.DEV",
      "*.maple.dev",
      "*.eu.maple.dev",
      "*",
      "localhost",
      "api.localhost",
      "maple.internal",
      "maple.local",
      "127.0.0.1",
      "10.0.0.1",
      "169.254.169.254",
      "::1",
      "[::1]",
      "https://api.maple.dev",
      "api.maple.dev:443",
      "api.maple.dev/v2",
      "api.maple.dev\r\n",
      "api..maple.dev",
      "-api.maple.dev",
      "singlelabel",
    ]) {
      expect(isPublicWorkerHostname(invalidHost)).toBe(false);
      expect(isAllowedMapleHost(invalidHost)).toBe(false);
    }
  });
});

describe("runtime-neutral module boundary", () => {
  test("pure Worker manifest, core helpers, and src/component/maple/** contain zero convex/*, _generated/*, or process.env references", async () => {
    const mapleComponentDir = new URL("../src/component/maple/", import.meta.url);
    const mapleComponentModules: Array<string> = [];
    for await (const relative of new Bun.Glob("**/*.ts").scan(mapleComponentDir.pathname)) {
      mapleComponentModules.push(`../src/component/maple/${relative}`);
    }
    expect(mapleComponentModules.length).toBeGreaterThanOrEqual(14);

    const runtimeNeutralModules = [
      "../src/worker-manifest.ts",
      "../src/core/maple.ts",
      "../src/regions.ts",
      "../src/credential.ts",
      "../src/identity.ts",
      "../src/client/index.ts",
      ...mapleComponentModules,
    ];

    for (const relativePath of runtimeNeutralModules) {
      const source = await Bun.file(new URL(relativePath, import.meta.url)).text();
      const specifiers = importSpecifiersOf(source);
      for (const specifier of specifiers) {
        expect(specifier === "convex" || specifier.startsWith("convex/")).toBe(false);
        expect(specifier.includes("_generated")).toBe(false);
      }
      expect(stripComments(source).includes("process.env")).toBe(false);
    }
  });
});

describe("pure Maple core helpers", () => {
  test("defaultMapleRegionFrom and maybeMapleRegionFrom resolve US/EU regions without reading process.env", () => {
    expect(defaultMapleRegionFrom(Option.none())).toBe("us");
    expect(defaultMapleRegionFrom(Option.some(""))).toBe("us");
    expect(defaultMapleRegionFrom(Option.some("   "))).toBe("us");
    expect(defaultMapleRegionFrom(Option.some("US"))).toBe("us");
    expect(defaultMapleRegionFrom(Option.some(" eu "))).toBe("eu");
    expect(() => defaultMapleRegionFrom(Option.some("ap"))).toThrow('MAPLE_REGION must be "us" or "eu", got "ap"');

    expect(maybeMapleRegionFrom(Option.none())).toEqual(Option.some("us"));
    expect(maybeMapleRegionFrom(Option.some("eu"))).toEqual(Option.some("eu"));
    expect(maybeMapleRegionFrom(Option.some("ap"))).toEqual(Option.none());
  });

  test("mapleAddressesFrom resolves regional defaults and applies explicit per-host overrides", () => {
    const noOverrides = { maybeApiUrl: Option.none(), maybeAppUrl: Option.none(), maybeIngestUrl: Option.none() };
    expect(mapleAddressesFrom("us", noOverrides)).toEqual(MAPLE_REGIONS.us);
    expect(mapleAddressesFrom("eu", noOverrides)).toEqual(MAPLE_REGIONS.eu);
    expect(
      mapleAddressesFrom("eu", {
        maybeApiUrl: Option.some("http://127.0.0.1:4100/"),
        maybeAppUrl: Option.some("http://127.0.0.1:4101///"),
        maybeIngestUrl: Option.some("http://127.0.0.1:4102/"),
      }),
    ).toEqual({
      api: "http://127.0.0.1:4100",
      app: "http://127.0.0.1:4101",
      ingest: "http://127.0.0.1:4102",
    });
  });

  test("mapleHostsOf and allMapleProductionHosts derive exact hostnames per region", () => {
    expect(mapleHostsOf("us")).toEqual(["api.maple.dev", "app.maple.dev", "ingest.maple.dev"]);
    expect(mapleHostsOf("eu")).toEqual(["api.eu.maple.dev", "app.eu.maple.dev", "ingest.eu.maple.dev"]);
    expect(allMapleProductionHosts()).toEqual([
      "api.maple.dev",
      "app.maple.dev",
      "ingest.maple.dev",
      "api.eu.maple.dev",
      "app.eu.maple.dev",
      "ingest.eu.maple.dev",
    ]);
  });

  test("scrubMapleSecrets redacts every non-empty secret occurrence", () => {
    expect(scrubMapleSecrets("apiKey=mpl_1 source=src_2 mpl_1", ["mpl_1", "src_2", ""])).toBe("apiKey=[REDACTED] source=[REDACTED] [REDACTED]");
    expect(scrubMapleSecrets("clean message", [])).toBe("clean message");
  });
});
