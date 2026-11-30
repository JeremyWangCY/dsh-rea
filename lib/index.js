/**
 * Full upstream REA, using DSH's maintained MCP bridge.
 *
 * The catalog is lazy by default (see ./gate.js): every upstream tool schema
 * stays out of every request until a real user message asks for reverse
 * engineering or the user runs `/rea`, which is where their per-request cost
 * comes from.
 *
 * Nothing here hardcodes the upstream version or the size of its catalog. Both
 * are read from the installed `rea-agents` dependency at runtime, because a
 * literal "6.4.0"/"170" is exactly what went stale the last time REA shipped a
 * release: the plugin must describe whatever version it is actually running.
 */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { readFile } from 'node:fs/promises'
import Schema from '@deepseek-ai/schemastery'
import * as mcp from './vendor/mcp-bridge.js'
import { createPromptAccess, registerPromptRoute } from './prompts.js'
import { installGate } from './gate.js'
import { registerReaCommand } from './command.js'
import { registerLoaderTools } from './loader.js'
import { ALL, CATEGORY_IDS, normalizeCategories } from './categories.js'
import yaml from 'js-yaml'
import semver from 'semver'

const require = createRequire(import.meta.url)
export const name = 'dsh-rea'
export const inject = ['tools', 'skills']
/** `commands` is optional: a headless profile may compose no command adapter. */
const OPTIONAL_COMMANDS = ['commands']
export const Config = Schema.object({
  enabled: Schema.boolean().default(true),
  serverName: Schema.string().default('rea'),
  // Compatibility check: previous versions silently hid 161 tools.
  tools: Schema.const('all').default('all'),
  nodeCommand: Schema.string().default(''),
  env: Schema.dict(Schema.string()).default({}),
  toolCallTimeoutMs: Schema.number().min(1).default(300000),
  failOnStartupError: Schema.boolean().default(true),
  // 'lazy' keeps the catalog out of every request until a user message asks for
  // reverse engineering; 'always' restores the unconditional v0.3 behavior.
  exposure: Schema.union(['lazy', 'always']).default('lazy'),
  // Whether a user message may also reveal the catalog by mentioning reverse
  // engineering. Off by default: talking about the gate names its own trigger
  // words, so inference is wrong exactly where it is most expensive.
  keywordUnlock: Schema.boolean().default(false),
  // Which categories a bare `/rea` (or `/rea <request>`) reveals. `all` keeps
  // the whole-catalog behavior; a profile that mostly does native work sets
  // [native] and adds the rest per session with `/rea add` or `rea_load`.
  defaultCategories: Schema.array(Schema.string()).default(['all']),
  // Which categories a keyword unlock reveals (only when keywordUnlock is on).
  keywordCategories: Schema.array(Schema.string()).default(['native']),
  // Whether the model gets rea_load / rea_unload (lazy exposure only). Off by
  // default: the two tools ride along with every request, and they let the model
  // widen its own view without a `/rea`, which a default install never offered.
  modelLoader: Schema.boolean().default(false),
  // Most new categories one rea_load call may add.
  loaderMaxPerCall: Schema.number().min(1).default(3),
  // Categories nobody can reveal, even with `all` (e.g. [capture] where the
  // packet and signal tools are Linux-only). Lazy exposure only: under 'always'
  // nothing is masked, so a non-empty list there is reported at activation.
  alwaysDeny: Schema.array(Schema.string()).default([]),
})

/**
 * Fail activation on a category id the plugin does not know.
 *
 * The lists are edited by hand in YAML, and a typo (`nativ`) would otherwise
 * silently reveal nothing. Naming the field tells the user which line to fix.
 * @param config - the plugin config.
 * @throws when a list names an unknown category, or a list has an unusable value.
 */
export function validateCategoryConfig(config) {
  for (const field of ['defaultCategories', 'keywordCategories', 'alwaysDeny']) {
    const { unknown } = normalizeCategories(config[field] ?? [])
    if (unknown.length > 0) {
      throw new Error(`dsh-rea: unknown REA category ${unknown.map(id => JSON.stringify(id)).join(', ')} in ${field}. Known: ${[...CATEGORY_IDS, ALL].join(', ')}.`)
    }
  }
  if (normalizeCategories(config.defaultCategories ?? []).valid.size === 0) {
    throw new Error('dsh-rea: defaultCategories must name at least one category, or /rea would reveal nothing.')
  }
  if ((config.alwaysDeny ?? []).some(id => String(id).trim().toLowerCase() === ALL)) {
    throw new Error('dsh-rea: alwaysDeny cannot contain "all": that would hide the whole catalog. Use exposure or /rea off instead.')
  }
  const denied = normalizeCategories(config.alwaysDeny ?? []).valid
  if ([...normalizeCategories(config.defaultCategories ?? []).valid].every(id => denied.has(id))) {
    throw new Error('dsh-rea: every category in defaultCategories is also in alwaysDeny, so /rea would reveal nothing.')
  }
}

export function upstreamPaths() {
  const root = dirname(require.resolve('rea-agents/package.json'))
  return {
    root,
    launcher: join(root, 'scripts', 'rea.mjs'),
    skillDir: join(root, 'skills', 'reverse-engineer-anything'),
  }
}

/**
 * The installed upstream `rea-agents` manifest.
 *
 * Read from the dependency rather than copied into this package, so log lines,
 * error messages, version gates and test assertions cannot drift from the
 * package actually bridged.
 * @returns the parsed upstream package.json.
 */
export function upstreamManifest() {
  return JSON.parse(require('fs').readFileSync(join(upstreamPaths().root, 'package.json'), 'utf8'))
}

/**
 * The exact upstream REA version this plugin is running.
 * @returns the upstream `rea-agents` version.
 */
export function upstreamVersion() {
  return upstreamManifest().version
}

/**
 * The Node range the pinned REA release itself enforces at launch.
 *
 * `rea-agents`' own dispatcher (`scripts/rea.mjs`) refuses to serve MCP outside
 * this range and exits 1 with `REA requires Node.js ...` on stderr. Reading the
 * range from that same manifest is what keeps this plugin's gate and the
 * launcher's gate identical: a second literal here would develop a gap again
 * (24.21.0 satisfied the plugin and was rejected by the launcher, which surfaced
 * only as `initial connection or tool synchronization failed`).
 * @returns the range, or undefined when upstream publishes none.
 */
export function upstreamNodeRange() {
  const range = upstreamManifest().engines?.node
  return typeof range === 'string' && range.length > 0 ? range : undefined
}

/**
 * Refuse a Node release the pinned REA release cannot run on.
 *
 * Deliberately the SAME range the launcher uses (see {@link upstreamNodeRange}),
 * so an unsupported runtime fails activation with the requirement and the way
 * out instead of starting a process that exits 1 before the MCP handshake.
 * @param version - the Node release to test; defaults to this process.
 * @throws when the release is outside the upstream range.
 */
export function assertSupportedNode(version = process.versions.node) {
  const range = upstreamNodeRange()
  // Upstream declaring no range means no gate to mirror; never invent one.
  if (range === undefined || semver.satisfies(version, range)) return
  throw new Error(`REA ${upstreamVersion()} requires Node ${range}, but this process runs Node ${version}. Configure nodeCommand with a supported Node executable; the REA launcher exits 1 on any other release. No Node installation or upgrade was attempted.`)
}

/**
 * Resolved bridge config for the pinned upstream launcher.
 * @param config - plugin config.
 * @param versions - runtime versions to judge; a seam for tests, `process.versions` in production.
 * @returns the MCP client config naming the launcher command.
 */
export function launcherConfig(config, versions = process.versions) {
  const paths = upstreamPaths()
  const electron = !!versions.electron
  // `failOnStartupError: false` asks for a bridge that starts with no catalog
  // instead of failing activation, so the gate only fails fast when a startup
  // failure would surface as one anyway. An explicit nodeCommand names its own
  // runtime: that one is judged by the launcher, whose refusal is reported with
  // the child's exit status and stderr (see lib/vendor/mcp-bridge.js).
  if (!config.nodeCommand && config.failOnStartupError) assertSupportedNode(versions.node)
  return mcp.Config({
    transport: 'stdio',
    serverName: config.serverName,
    command: config.nodeCommand || process.execPath,
    args: [paths.launcher, 'mcp'],
    env: { ...(!config.nodeCommand && electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}), ...config.env },
    toolCallTimeoutMs: config.toolCallTimeoutMs,
    failOnStartupError: config.failOnStartupError,
    // REA is a stateful MCP server. Do not silently lose target/ledger state
    // by reconnecting and replaying into a fresh process after a disconnect.
    reconnect: { enabled: false },
  })
}

export async function upstreamSkill() {
  const { skillDir } = upstreamPaths()
  const path = join(skillDir, 'SKILL.md')
  const raw = await readFile(path, 'utf8')
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw)
  if (!match) throw new Error('Invalid upstream REA skill frontmatter')
  const metadata = yaml.load(match[1])
  return {
    name: metadata.name,
    description: metadata.description,
    content: match[2],
    metadata: metadata.metadata,
    source: 'runtime',
    provider: 'dsh-rea',
    path,
    resourceBase: { kind: 'directory', path: skillDir },
  }
}

/**
 * Own the REA skill's registration across the gate's unlock/relock cycle.
 *
 * The skill must be registered once, not once per agent, and must be released
 * again as soon as no agent has the catalog revealed - otherwise a session that
 * ran `/rea` and then `/rea off` keeps paying for the skill line in every
 * request. Registration goes through the plugin context, not the agent's:
 * `agent.ctx` has no `skills` inject on DSH 0.2.1-rc.2, where reading it threw
 * "cannot get property skills without inject" and took the host down on `/rea`.
 *
 * @param skills - the plugin context's skills service.
 * @param skill - the upstream skill description to register.
 * @returns the unlock/relock handlers plus a read-only registration probe.
 */
export function createSkillLifespan(skills, skill) {
  let registered = false
  let dispose
  const release = function () {
    if (dispose === undefined) return false
    try {
      dispose()
    } catch {
      // A throwing disposer must not wedge the gate; the bookkeeping below is
      // what decides whether the next unlock registers again.
    }
    dispose = undefined
    registered = false
    return true
  }
  return {
    /** Register the skill once, if an agent just revealed the catalog. */
    onUnlock() {
      if (registered) return
      registered = true
      const result = skills.register(skill)
      dispose = typeof result === 'function'
        ? result
        : (typeof result?.dispose === 'function' ? () => result.dispose() : undefined)
    },
    /**
     * Release the skill once no agent has the catalog revealed.
     * @param gate - the live gate, read for its unlocked count.
     */
    onRelock(gate) {
      if (gate !== undefined && gate.unlockedCount > 0) return
      release()
    },
    /** Whether the skill is currently registered. */
    get isRegistered() {
      return registered
    },
  }
}

export async function apply(ctx, config) {
  if (!config.enabled) return
  // Before any side effect: a bad category must stop activation cleanly.
  validateCategoryConfig(config)
  // Same body and references as the installed upstream package. No shortened
  // replacement workflow; no writes to ~/.agents or Codex's configuration.
  const skill = await upstreamSkill()
  const lazy = config.exposure === 'lazy'
  // 'always' registers the skill globally, exactly as v0.3 did. Under 'lazy'
  // it is registered per agent from the gate's unlock hook, so a session that
  // never mentions reverse engineering does not pay for its catalog line either.
  if (!lazy) ctx.skills.register(skill)
  const access = createPromptAccess(config.toolCallTimeoutMs)
  const sharedBridge = {
    name: 'dsh-rea-shared-mcp', inject: mcp.inject,
    async apply(bridgeCtx, bridgeConfig) { await mcp.apply(bridgeCtx, bridgeConfig, access.connected) },
  }
  const bridge = ctx.plugin(sharedBridge, launcherConfig(config))
  await bridge
  // The prompt endpoint is optional and web-only: `ctx.inject` keeps a
  // CLI/headless profile (no webServer) on the full tool catalog instead of
  // failing activation. It rides the Host's own HTTP carrier behind the
  // Connection trust fence; the Connection service's plugin-private `handle()`
  // path cannot be used by a third-party plugin.
  ctx.inject(['webServer'], webCtx => webCtx.effect(
    () => registerPromptRoute(webCtx.webServer, webCtx.get('connection'), access, config.serverName),
    'dsh-rea: prompts route',
  ))
  if (!lazy) {
    if (config.alwaysDeny.length > 0) {
      ctx.logger.warn(`dsh-rea: alwaysDeny (${config.alwaysDeny.join(', ')}) only applies with exposure: lazy; with exposure: always every REA tool stays visible`)
    }
    ctx.logger.info(`dsh-rea: upstream REA ${upstreamVersion()} full-catalog bridge + original skill + shared-session prompts/completions ready (exposure: always)`)
    return
  }
  // Lazy exposure: the connection above is already live and owns the single REA
  // process, so prompts/completions keep working. Only the model-facing catalog
  // is conditional now. Registering the per-agent skill needs the skills service
  // on this context, which the plugin already injects.
  // Held in a box rather than read through the `gateHandle` binding: installGate
  // already calls gateOrRestore() on live agents before it returns, so a hook
  // that reached for `gateHandle` could run while that binding is still in its
  // temporal dead zone.
  const gateRef = { current: undefined }
  const lifespan = createSkillLifespan(ctx.skills, skill)
  const gateHandle = installGate(ctx, {
    serverName: config.serverName,
    keywordUnlock: config.keywordUnlock,
    defaultCategories: config.defaultCategories,
    keywordCategories: config.keywordCategories,
    alwaysDeny: config.alwaysDeny,
    onUnlock: () => lifespan.onUnlock(),
    // Drop the global skill again once no agent has REA revealed, so `/rea off`
    // stops costing the skill line too. Reads through gateRef because the sweep
    // above can run this before `gateHandle` is assigned.
    onRelock: () => lifespan.onRelock(gateRef.current),
  })
  gateRef.current = gateHandle.gate
  // The explicit switch. Registered through ctx.inject because a profile may
  // compose no command adapter at all, and its absence is not an activation error.
  ctx.inject(OPTIONAL_COMMANDS, commandCtx => commandCtx.effect(
    () => registerReaCommand(commandCtx, { gate: gateHandle.gate }),
    'dsh-rea: /rea command',
  ))
  ctx.effect(() => () => gateHandle.dispose(), 'dsh-rea: lazy catalog gate')
  // The model's own switch. Never under 'always' (nothing is hidden there), and
  // never named like an REA tool, or the gate would mask it from the agent.
  if (config.modelLoader) {
    ctx.effect(
      () => registerLoaderTools(ctx, { gate: gateHandle.gate, maxPerCall: config.loaderMaxPerCall }),
      'dsh-rea: loader tools',
    )
  }
  // The initial sync above already ran, but a Host can mount this plugin before
  // the bridge's first generation lands; resync once now so masks cover it.
  gateHandle.resync()
  ctx.logger.info(`dsh-rea: upstream REA ${upstreamVersion()} bridge is live; the full tool catalog and skill stay out of requests until \`/rea\` is run, which reveals ${config.defaultCategories.join(', ')} (exposure: lazy)`)
}
