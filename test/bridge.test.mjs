// The vendored bridge is what spawns REA, so it is also the only place that
// knows why a spawn failed. These tests mount the real bridge on the real
// Cordis ToolRuntime and make the child refuse the way REA's launcher does.
import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as bridge from '../lib/vendor/mcp-bridge.js'

/** The exact line the pinned REA launcher writes before exiting 1. */
const REFUSAL = 'REA requires Node.js 22.x (>=22.23.4), 24.x (>=24.22.1), 26.12.1+; this process runs Node.js 24.21.0. Install a supported release, then retry.'

/**
 * A host context with a real tool registry, disconnected again on teardown.
 * @returns the live context.
 */
async function host() {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(Tools, { mode: 'native' })
  return ctx
}

/**
 * A stdio server that refuses to start, exactly like the REA launcher on an
 * unsupported Node release: one stderr line, then exit 1.
 * @param line - the stderr line to write.
 * @returns the bridge config naming this process as the child.
 */
function refusingConfig(line) {
  return bridge.Config({
    transport: 'stdio',
    serverName: 'rea',
    command: process.execPath,
    args: ['-e', `process.stderr.write(${JSON.stringify(line + '\n')}); process.exit(1)`],
    // A refused start must be reported, not retried: reconnect is off in the
    // plugin for the same reason (a fresh REA process loses its target state).
    failOnStartupError: true,
    reconnect: { enabled: false },
  })
}

test('a refused start reports the child exit status and the launcher stderr line', async () => {
  const ctx = await host()
  try {
    let failure
    try {
      const fiber = await ctx.plugin(bridge, refusingConfig(REFUSAL))
      // Cordis stores an activation error on the fiber instead of rejecting.
      failure = fiber.error
    } catch (error) {
      failure = error
    }
    assert.ok(failure, 'a refused start must not be silent')
    const message = String(failure.message)
    // The generic summary stays the headline, so existing diagnostics still match.
    assert.match(message, /initial connection or tool synchronization failed/u)
    // ...and the reason the child refused is now part of the same message.
    assert.ok(message.includes(REFUSAL), message)
    assert.match(message, /exit code 1/u)
    // The SDK error stays attached as the cause; it is not replaced.
    assert.ok(failure.cause, 'the underlying error must stay attached')
    assert.match(String(failure.cause.message), /Connection closed|MCP error/u)
    // A failed start leaves no REA tools behind.
    assert.deepEqual(ctx.tools.schemas().filter((schema) => schema.name.startsWith('mcp__rea__')), [])
  } finally {
    await ctx.fiber.dispose()
  }
})

test('a start that is allowed to fail without failing activation logs the same reason', async () => {
  const ctx = await host()
  const warnings = []
  try {
    // The warn level is above the logger's default floor, so the exporter has to
    // ask for debug-or-better to observe it.
    ctx.logger.exporter({ colors: 0, levels: { default: 3 }, export: (message) => warnings.push(message.args.join(' ')) })
    // failOnStartupError: false asks for a live bridge with no catalog; that
    // path never throws, so the stderr line has to reach the log instead.
    await ctx.plugin(bridge, bridge.Config({ ...refusingConfig(REFUSAL), failOnStartupError: false }))
    assert.equal(ctx.tools.schemas().filter((schema) => schema.name.startsWith('mcp__rea__')).length, 0)
    const refusal = warnings.filter((text) => text.includes('connection attempt failed'))
    assert.ok(refusal.length > 0, warnings.join('\n'))
    assert.ok(refusal.some((text) => text.includes(REFUSAL)), warnings.join('\n'))
    assert.ok(refusal.some((text) => /exit code 1/u.test(text)), warnings.join('\n'))
  } finally {
    await ctx.fiber.dispose()
  }
})
