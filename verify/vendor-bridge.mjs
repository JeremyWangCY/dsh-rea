// Reproducible copy of the MIT official bridge. No tool algorithm is changed;
// the only local edit exposes the live Client to the prompt facade.
import { createRequire } from 'node:module'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const EXPECTED_VERSION = '0.1.5-rc.3'

/** The reviewed local patch, as exact source substitutions. */
const CHANGES = [
  ['const owner = scopeOf(ctx) ?? ctx.root;', 'const owner = scopeOf(ctx) ?? registrationOwner(ctx);'],
  ['async function apply(ctx, config) {', `function registrationOwner(ctx) {
	const viaSymbol = ctx[Symbol.for("cordis.root")];
	if (viaSymbol !== void 0) return viaSymbol;
	// cordis 4.1.x and older expose the root context as a plain property; 4.2
	// replaced it with an injected service that throws when read here.
	try {
		return ctx.root ?? ctx;
	} catch {
		return ctx;
	}
}
async function apply(ctx, config, onClient) {`],
  ['function startConnection(ctx, config, policy) {', 'function startConnection(ctx, config, policy, onClient) {'],
  ['\t\tclient = void 0;\n\t\tclientClosed = void 0;\n\t\tscheduleReconnect();', '\t\tclient = void 0;\n\t\tclientClosed = void 0;\n\t\tonClient?.(undefined);\n\t\tscheduleReconnect();'],
  ['\t\t\tawait enqueueSync(generation, startup ? startupOpts : opts);', '\t\t\tawait enqueueSync(generation, startup ? startupOpts : opts);\n\t\t\tif (isCurrent(generation) && !hasClosed()) onClient?.(generation);'],
  ['\t\t\tdisposed = true;', '\t\t\tdisposed = true;\n\t\t\tonClient?.(undefined);'],
  ['startConnection(ctx, config, reconnect);', 'startConnection(ctx, config, reconnect, onClient);'],
  // Diagnosable startup failures: keep the child's exit status and stderr tail
  // (stderr keeps reaching this process's stderr) and quote them in the failure.
  ["/**\n* Create an MCP transport from the resolved plugin config.\n*\n* @param config - Resolved plugin config discriminated on `transport`.\n* @returns A connected-ready MCP Transport (stdio or Streamable HTTP).\n*/\nfunction createTransport(config) {\n\tswitch (config.transport) {\n\t\tcase \"stdio\": return new StdioClientTransport({\n\t\t\tcommand: config.command,\n\t\t\targs: config.args,\n\t\t\tenv: buildChildEnv(config.env),\n\t\t\tcwd: config.cwd\n\t\t});", "/**\n* Upper bound on the child stderr retained for diagnostics. What arrives is\n* echoed to this process's stderr as it arrives, byte for byte; only the quote\n* kept for the message is bounded.\n*/\nconst STDERR_TAIL_LIMIT = 4096;\n/** Lines of that tail quoted in one failure message. */\nconst STDERR_QUOTE_LINES = 4;\n/**\n* Stdio transport that keeps two facts the SDK discards: the spawned child's\n* exit status and its stderr. A server that refuses to start (`REA requires\n* Node.js ...`) or dies on a bad command explains itself on stderr and exits\n* non-zero; without this the only visible cause is \"connection closed\".\n*/\nclass ReportingStdioTransport extends StdioClientTransport {\n\t/** Exit status of the spawned child, once it has closed. */\n\texitStatus;\n\t/** Last {@link STDERR_TAIL_LIMIT} bytes the child wrote to stderr, undecoded. */\n\tstderrTail = Buffer.alloc(0);\n\tasync start() {\n\t\tconst started = super.start();\n\t\t// spawn() runs synchronously inside start(), so the child already exists.\n\t\t// The SDK's own close handler drops the status; this listener keeps it.\n\t\tthis._process?.on(\"close\", (code, signal) => {\n\t\t\tthis.exitStatus = {\n\t\t\t\tcode: code ?? null,\n\t\t\t\tsignal: signal ?? null\n\t\t\t};\n\t\t});\n\t\tconst stderr = this.stderr;\n\t\tif (stderr !== null) {\n\t\t\t// Bytes, not text: a child on a non-UTF-8 code page (a Windows\n\t\t\t// cmd.exe error is cp936/cp950/cp932) has to reach this process's\n\t\t\t// stderr unchanged, so nothing decodes the stream.\n\t\t\tstderr.on(\"data\", (chunk) => {\n\t\t\t\tprocess.stderr.write(chunk);\n\t\t\t\tthis.stderrTail = Buffer.concat([this.stderrTail, chunk]).subarray(-STDERR_TAIL_LIMIT);\n\t\t\t});\n\t\t}\n\t\treturn started;\n\t}\n}\n/**\n* One-line parenthetical describing how a child failed: its exit status and the\n* tail of what it wrote to stderr. Empty when the transport reported neither.\n*\n* @param transport - transport of the failed generation, if one was created.\n* @returns `\" (child exit code 1; stderr: ...)\"`, or `\"\"`.\n*/\nfunction transportDiagnostics(transport) {\n\tconst parts = [];\n\tconst exit = transport?.exitStatus;\n\tif (exit !== void 0) parts.push(exit.signal === null ? `exit code ${exit.code}` : `signal ${exit.signal}`);\n\tconst tail = transport?.stderrTail?.toString(\"utf8\").trim();\n\tif (tail !== void 0 && tail !== \"\") parts.push(`stderr: ${tail.split(\"\\n\").slice(-STDERR_QUOTE_LINES).join(\" | \")}`);\n\treturn parts.length === 0 ? \"\" : ` (child ${parts.join(\"; \")})`;\n}\n/**\n* Create an MCP transport from the resolved plugin config.\n*\n* @param config - Resolved plugin config discriminated on `transport`.\n* @returns A connected-ready MCP Transport (stdio or Streamable HTTP).\n*/\nfunction createTransport(config) {\n\tswitch (config.transport) {\n\t\tcase \"stdio\": return new ReportingStdioTransport({\n\t\t\tcommand: config.command,\n\t\t\targs: config.args,\n\t\t\tenv: buildChildEnv(config.env),\n\t\t\tcwd: config.cwd,\n\t\t\tstderr: \"pipe\"\n\t\t});"],
  ['\t/** The real error from the first connection attempt, for startup-await diagnostics. */\n\tlet firstAttemptError;', '\t/** The real error from the first connection attempt, for startup-await diagnostics. */\n\tlet firstAttemptError;\n\t/** How the first attempt\'s child failed (exit status, stderr tail), for the same diagnostics. */\n\tlet firstAttemptDiagnostics = "";'],
  ['\t\ttry {\n\t\t\tawait generation.connect(createTransport(config));', '\t\tconst transport = createTransport(config);\n\t\ttry {\n\t\t\tawait generation.connect(transport);'],
  ['\t\t\tif (firstAttemptError === void 0) firstAttemptError = error;\n\t\t\tif (isCurrent(generation)) ctx.logger.warn(`${label}: connection attempt failed: ${String(error)}`);', '\t\t\tif (firstAttemptError === void 0) firstAttemptError = error;\n\t\t\tif (firstAttemptDiagnostics === "") firstAttemptDiagnostics = transportDiagnostics(transport);\n\t\t\tif (isCurrent(generation)) ctx.logger.warn(`${label}: connection attempt failed: ${String(error)}${transportDiagnostics(transport)}`);'],
  ['\t\t\treturn { error: firstAttemptError ?? /* @__PURE__ */ new Error(`${label}: initial connection failed`) };', '\t\t\treturn {\n\t\t\t\terror: firstAttemptError ?? /* @__PURE__ */ new Error(`${label}: initial connection failed`),\n\t\t\t\tdiagnostics: firstAttemptDiagnostics\n\t\t\t};'],
  ['\tif (outcome.error !== void 0 && config.failOnStartupError) throw new Error(`mcp-client(${config.serverName}): initial connection or tool synchronization failed`, { cause: outcome.error });', '\tif (outcome.error !== void 0 && config.failOnStartupError) throw new Error(`mcp-client(${config.serverName}): initial connection or tool synchronization failed${outcome.diagnostics ?? ""}`, { cause: outcome.error });'],
]

/**
 * Render the vendored bridge from the installed upstream package.
 * @returns upstream identity, digests, and the exact file text.
 */
export async function renderVendoredBridge() {
  const root = dirname(require.resolve('@deepseek-ai/dsh-mcp-client/package.json'))
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  if (pkg.version !== EXPECTED_VERSION) throw Error(`Review the upstream bridge before updating the vendor: expected ${EXPECTED_VERSION}, found ${pkg.version}`)
  const source = await readFile(join(root, 'lib/index.js'), 'utf8')
  let modified = source
  for (const [before, after] of CHANGES) {
    if (modified.split(before).length !== 2) throw Error(`Patch anchor ambiguous or missing: ${JSON.stringify(before)}`)
    modified = modified.replace(before, after)
  }
  const sha = createHash('sha256').update(source).digest('hex')
  const code = `// Vendored from @deepseek-ai/dsh-mcp-client ${pkg.version} (MIT).
//
// MIT License
//
// Copyright (c) 2026 DeepSeek
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
//
// Upstream source SHA256 ${sha}
// Local changes, three reviewed: (1) an optional fourth \`onClient\` argument
// exposes the live MCP Client so the prompt/completions facade shares this exact
// connection and process; (2) the registration scope resolves the root context
// through the \`cordis.root\` symbol, falling back to the plain \`ctx.root\`
// property that cordis 4.1 still has — DSH 0.2.3's cordis 4.2 makes that
// property an injected service that throws "cannot get property root without
// inject"; (3) a stdio transport that keeps the child's exit status and a
// bounded stderr tail, echoed to this process's stderr as before, so a server
// that refuses to start reports why instead of only "connection closed". No tool
// registration, transport protocol, reconnect or disposal behavior is altered.
// Regenerate with \`node verify/vendor-bridge.mjs\`.
${modified}`
  return { version: pkg.version, upstreamSha256: sha, patches: CHANGES.length, code }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { version, upstreamSha256, patches, code } = await renderVendoredBridge()
  await mkdir(new URL('../lib/vendor/', import.meta.url), { recursive: true })
  await writeFile(new URL('../lib/vendor/mcp-bridge.js', import.meta.url), code)
  console.log(JSON.stringify({ version, upstreamSha256, patches }))
}
