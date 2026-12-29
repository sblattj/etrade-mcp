#!/usr/bin/env bun
/**
 * Builds the node-runnable `dist/` this package ships to npm.
 *
 * Bundles every CLI entrypoint + the library barrel with Bun.build (target: "node", format:
 * "esm"). The MCP server (dist/mcp.js) is one self-contained, minified file: every dependency is
 * inlined, so an idle server loads one module instead of a few hundred and uses noticeably
 * less memory. The other entrypoints leave the runtime deps (@modelcontextprotocol/sdk,
 * oauth-1.0a, zod, dotenv) external, so they resolve from the consumer's node_modules. All entrypoints live
 * directly in src/, so Bun.build's shared-root output naming lands flat at dist/<name>.js — never
 * dist/src/<name>.js (src/mcp.ts relies on this: it locates ../package.json relative to its own
 * compiled location, which only resolves correctly one path segment below the package root).
 *
 * Bun.build strips or leaves shebangs inconsistently across entrypoints, so every CLI output gets
 * its leading line normalized to `#!/usr/bin/env node` (never the bundler's own emission, never
 * `#!/usr/bin/env bun` — this dist ships to plain `node` via `npx -y etrade-mcp`) and chmod 755.
 * `src/index.ts` is a plain importable library module, not a CLI: no shebang, no exec bit.
 *
 * The server bundle leaves out ajv. The SDK only uses it to check the answers to elicitation
 * requests (`server.elicitInput`), which this server never sends; a stub that throws stands in.
 * The licenses of everything inlined go to dist/THIRD-PARTY-LICENSES.txt.
 *
 * Run via `bun run build` (`bun scripts/build.ts [outdir]`); also invoked automatically by
 * `prepublishOnly` before every `npm publish`. dist/ stays gitignored — it is build output, never
 * committed.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const DIST = resolve(process.argv[2] ?? resolve(ROOT, "dist"));

// name -> whether it's a CLI (gets the node shebang + exec bit) or a plain library module.
const ENTRYPOINTS: Record<string, { src: string; bin: boolean }> = {
	mcp: { src: "src/mcp.ts", bin: true },
	auth: { src: "src/auth.ts", bin: true },
	"auth-start": { src: "src/auth-start.ts", bin: true },
	"auth-finish": { src: "src/auth-finish.ts", bin: true },
	"auth-renew-cli": { src: "src/auth-renew-cli.ts", bin: true },
	"totp-cli": { src: "src/totp-cli.ts", bin: true },
	"login-fill": { src: "src/login-fill.ts", bin: true },
	index: { src: "src/index.ts", bin: false },
};

const EXTERNAL = [
	"@modelcontextprotocol/sdk",
	"@modelcontextprotocol/sdk/*",
	"oauth-1.0a",
	"zod",
	"dotenv",
];

// Stands in for the SDK's ajv-backed validator in the server bundle (see the header).
const withoutAjv: import("bun").BunPlugin = {
	name: "without-ajv",
	setup(build) {
		build.onLoad({ filter: /sdk[\\/]dist[\\/]esm[\\/]validation[\\/]ajv-provider\.js$/ }, () => ({
			loader: "js",
			contents:
				"export class AjvJsonSchemaValidator { getValidator() { throw new Error('this build has no elicitation support'); } }",
		}));
	},
};

/** Writes the license of every package inlined into the server bundle. */
function writeLicenses(inputs: string[]) {
	const dirs = new Set<string>();
	for (const input of inputs) {
		const m = input.match(/^(.*node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/);
		if (m) dirs.add(resolve(ROOT, m[1]));
	}
	const blocks = [...dirs].sort().map((dir) => {
		const { name, version } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
		const file = readdirSync(dir).find((f) => /^licen[cs]e/i.test(f));
		if (!file || !existsSync(join(dir, file))) {
			console.error(`[build] ✗ no license file for bundled package ${name}`);
			process.exit(1);
		}
		return `${name} ${version}\n\n${readFileSync(join(dir, file), "utf8").trim()}\n`;
	});
	writeFileSync(
		resolve(DIST, "THIRD-PARTY-LICENSES.txt"),
		`Packages inlined into dist/mcp.js.\n\n${blocks.join(`\n${"-".repeat(72)}\n\n`)}`,
	);
}

const SHEBANG_RE = /^#!.*\n/;
const NODE_SHEBANG = "#!/usr/bin/env node\n";

async function main() {
	// The folder is wiped, so a folder given on the command line must be new, empty or dist/ itself.
	if (DIST !== resolve(ROOT, "dist") && existsSync(DIST) && readdirSync(DIST).length > 0) {
		throw new Error(`refusing to overwrite ${DIST}: it is not empty`);
	}
	rmSync(DIST, { recursive: true, force: true });
	mkdirSync(DIST, { recursive: true });

	const { mcp, ...others } = ENTRYPOINTS;

	const result = await Bun.build({
		entrypoints: Object.values(others).map((e) => resolve(ROOT, e.src)),
		outdir: DIST,
		target: "node",
		format: "esm",
		external: EXTERNAL,
	});
	const server = await Bun.build({
		entrypoints: [resolve(ROOT, mcp.src)],
		outdir: DIST,
		target: "node",
		format: "esm",
		minify: true,
		metafile: true,
		plugins: [withoutAjv],
	});

	if (!result.success || !server.success) {
		for (const log of [...result.logs, ...server.logs]) console.error(log);
		console.error("[build] ✗ Bun.build failed");
		process.exit(1);
	}
	writeLicenses(Object.keys(Object.values(server.metafile!.outputs)[0].inputs));

	// Verify the flat-dist contract before touching shebangs, so a future entrypoint added under a
	// subdirectory (which would break the ../package.json resolution in mcp.ts) fails loudly here
	// rather than shipping a broken bin.
	for (const [name, meta] of Object.entries(ENTRYPOINTS)) {
		const outPath = resolve(DIST, `${name}.js`);
		let content: string;
		try {
			content = readFileSync(outPath, "utf8");
		} catch {
			console.error(`[build] ✗ expected flat output missing: dist/${name}.js (from ${meta.src})`);
			process.exit(1);
		}

		if (meta.bin) {
			let stripped = content.replace(SHEBANG_RE, "");
			// Under Bun the "// @bun" marker makes this file load as Latin-1, which garbles every
			// non-ASCII character in the tool descriptions and replies.
			if (name === "mcp") stripped = stripped.replace(/^\/\/ @bun\n/, "");
			writeFileSync(outPath, NODE_SHEBANG + stripped);
			chmodSync(outPath, 0o755);
		}
	}

	const built = Object.keys(ENTRYPOINTS)
		.map((n) => `dist/${n}.js`)
		.join(", ");
	console.error(`[build] ✓ ${result.outputs.length + server.outputs.length} output(s): ${built}`);
}

async function buildTypes() {
	const tsc = Bun.spawn(
		[resolve(ROOT, "node_modules/.bin/tsc"), "--project", "tsconfig.build.json", "--outDir", DIST],
		{ cwd: ROOT, stdout: "inherit", stderr: "inherit" },
	);
	const code = await tsc.exited;
	if (code !== 0) {
		console.error("[build] ✗ declaration emit (tsc --project tsconfig.build.json) failed");
		process.exit(code);
	}
	console.error("[build] ✓ dist/index.d.ts (+ per-module .d.ts) emitted");
}

await main();
await buildTypes();
