/**
 * The published server must stay one self-contained file. Builds into a temp package with no
 * node_modules and checks bytes, imports and a real handshake, so a dependency that slips back
 * out of the bundle (or ajv slipping back in) fails here.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const pkg = mkdtempSync(join(tmpdir(), "etrade-bundle-"));
const server = join(pkg, "dist/mcp.js");

beforeAll(() => {
  cpSync(join(ROOT, "package.json"), join(pkg, "package.json"));
  const build = Bun.spawnSync([process.execPath, join(ROOT, "scripts/build.ts"), join(pkg, "dist")], { cwd: ROOT });
  if (build.exitCode !== 0) throw new Error(build.stderr.toString());
}, 60_000);

afterAll(() => rmSync(pkg, { recursive: true, force: true }));

async function converse(runtime: string) {
  const messages = [
    { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list", params: {} },
    { id: 3, method: "tools/call", params: { name: "etrade_list_accounts", arguments: {} } },
    { id: 4, method: "tools/call", params: { name: "etrade_get_balance", arguments: {} } },
  ];
  const child = Bun.spawn([runtime, server], {
    cwd: pkg,
    env: { PATH: process.env.PATH ?? "", HOME: pkg, ETRADE_PROD_API_KEY: "fake", ETRADE_PROD_API_SECRET: "fake", ETRADE_ALLOW_ORDERS: "1" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  const replies = new Map<number, any>();
  try {
    child.stdin.write(messages.map((m) => `${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`).join(""));
    child.stdin.flush();
    const decoder = new TextDecoder();
    let buffer = "";
    const reader = child.stdout.getReader();
    while (replies.size < 4) {
      const { value: chunk, done } = await reader.read();
      if (done) throw new Error(`server exited after ${replies.size} replies`);
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const message = JSON.parse(line);
        replies.set(message.id, message.result);
      }
    }
  } finally {
    child.kill();
  }
  return replies;
}

describe("published server bundle", () => {
  test("imports nothing but Node built-ins", () => {
    const specifiers = new Bun.Transpiler({ loader: "js" }).scanImports(readFileSync(server, "utf8").replace(/^#!.*\n/, "")).map((i) => i.path);
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.filter((s) => !builtinModules.includes(s.replace(/^node:/, "")))).toEqual([]);
  });

  test("stays small: ajv alone would add more than 100 kB", () => {
    expect(statSync(server).size).toBeLessThan(300_000);
  });

  test("ships the licenses of what it inlines", () => {
    const text = readFileSync(join(pkg, "dist/THIRD-PARTY-LICENSES.txt"), "utf8");
    for (const name of ["@modelcontextprotocol/sdk", "zod", "dotenv", "oauth-1.0a"]) expect(text).toContain(name);
  });

  test("nothing asks the client for input, so the ajv stub is never reached", () => {
    for (const file of new Bun.Glob("**/*.ts").scanSync(join(ROOT, "src"))) {
      if (!file.startsWith("__tests__")) expect(readFileSync(join(ROOT, "src", file), "utf8")).not.toContain("elicitInput");
    }
  });

  test("says which keys are missing without dumping the minified source", () => {
    const run = Bun.spawnSync(["node", server], { cwd: pkg, env: { PATH: process.env.PATH ?? "", HOME: pkg } });
    expect(run.exitCode).toBe(1);
    expect(run.stderr.toString()).toContain("Missing E*TRADE credentials for env=prod. Set ETRADE_PROD_API_KEY");
    expect(run.stderr.toString().length).toBeLessThan(300);
  });

  for (const runtime of ["node", process.execPath]) {
    test(`answers with no node_modules under ${runtime === "node" ? "node" : "bun"}`, async () => {
      const replies = await converse(runtime);
      const tools = replies.get(2).tools;
      expect(tools).toHaveLength(11);
      expect(JSON.stringify(tools)).toContain("STEP 2 \u2014 SENDS");
      expect(replies.get(3).content[0].text).toContain("token missing");
      expect(replies.get(4).isError).toBe(true);
    }, 30_000);
  }
});
