import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import yaml from 'js-yaml'
import * as plugin from '../lib/index.js'
import { ReaVisibilityGate } from '../lib/gate.js'
import { renderVendoredBridge } from '../verify/vendor-bridge.mjs'

/**
 * Concatenate the upstream compiled runtime so a prompt name can be looked up
 * wherever the bundler happened to place it.
 * @returns every shipped dist file joined.
 */
async function readAllDist() {
  const root = join(plugin.upstreamPaths().root, 'dist')
  const files = await readdir(root, { recursive: true })
  const parts = []
  for (const rel of files) {
    if (!rel.endsWith('.js')) continue
    parts.push(await readFile(join(root, rel), 'utf8'))
  }
  return parts.join('\n')
}

test('default config preserves all tools and reports startup failure', () => {
 const config=plugin.Config({})
 assert.equal(config.tools,'all')
 assert.equal(config.failOnStartupError,true)
 assert.equal(config.nodeCommand,'')
 assert.deepEqual(config.env,{})
 assert.throws(()=>plugin.Config({tools:'entry'}))
})
test('launcher uses exact dependency without network package runner', async () => {
 const paths=plugin.upstreamPaths()
 const pkg=JSON.parse(await readFile(join(paths.root,'package.json'),'utf8'))
 assert.equal(pkg.version,plugin.upstreamVersion())
 assert.match(pkg.version,/^\d+\.\d+\.\d+$/)
 const config=plugin.launcherConfig(plugin.Config({nodeCommand:process.execPath,env:{REA_TEST_VALUE:'explicit'}}))
 assert.equal(config.command,process.execPath)
 assert.deepEqual(config.args,[paths.launcher,'mcp'])
 assert.equal(config.env.REA_TEST_VALUE,'explicit')
 assert.equal(config.reconnect.enabled,false)
})
test('original skill body and all upstream references are preserved', async () => {
 const skill=await plugin.upstreamSkill()
 const raw=await readFile(skill.path,'utf8')
 const match=/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw)
 const metadata=yaml.load(match[1])
 assert.equal(skill.content,match[2])
 assert.equal(skill.name,metadata.name)
 assert.deepEqual(skill.metadata,metadata.metadata)
 assert.equal(skill.resourceBase.path,plugin.upstreamPaths().skillDir)
 const refs=await readdir(join(skill.resourceBase.path,'references'))
 assert.equal(refs.filter(n=>n.endsWith('.md')).length,8)
})
test('bundle patch inserts plugin with valid id/name', async () => {
 const pkg=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'))
 const patch=yaml.load(await readFile(new URL(`../${pkg.dsh.bundle.patch}`,import.meta.url),'utf8'))
 assert.equal(patch[0].insert[0].name,pkg.name)
 assert.equal(patch[0].insert[0].id,'dsh-rea')
})
test('vendored bridge is exactly upstream plus the documented local changes', async () => {
  const { code, upstreamSha256, patches } = await renderVendoredBridge()
  assert.equal(patches, 13)
  assert.match(upstreamSha256, /^[a-f0-9]{64}$/)
  assert.equal(await readFile(new URL('../lib/vendor/mcp-bridge.js', import.meta.url), 'utf8'), code)
  // The notice and the only semantic edits are both present.
  assert.match(code, /Copyright \(c\) 2026 DeepSeek/)
  assert.equal(code.split('onClient?.(generation)').length - 1, 1)
  // DSH 0.2.3 turned `ctx.root` into an injected service, so the vendored
  // fallback must reach the root context through the `cordis.root` symbol while
  // still working on cordis 4.1, where the root context is a plain property.
  assert.match(code, /scopeOf\(ctx\) \?\? registrationOwner\(ctx\)/)
  assert.match(code, /ctx\[Symbol\.for\("cordis\.root"\)\]/)
  assert.match(code, /return ctx\.root \?\? ctx/)
  // Only the notice above may still name the old property on the call site.
  assert.equal(code.split('?? ctx.root').length - 1, 0)
  // The child's exit status and stderr tail are what turn a refused start into
  // an explanation instead of "connection closed"; stderr must still reach the
  // host (it used to be inherited), so the captured tail is echoed on data.
  assert.match(code, /class ReportingStdioTransport extends StdioClientTransport/u)
  assert.match(code, /stderr: "pipe"/u)
  assert.match(code, /process\.stderr\.write\(chunk\)/u)
  // Nothing may decode the child's stderr: a Windows cmd.exe error arrives in
  // cp936/cp950/cp932, and decoding it as UTF-8 replaced those bytes with U+FFFD.
  assert.doesNotMatch(code, /setEncoding/u)
  assert.match(code, /stderrTail = Buffer\.alloc\(0\)/u)
  assert.match(code, /Buffer\.concat\(\[this\.stderrTail, chunk\]\)\.subarray\(-STDERR_TAIL_LIMIT\)/u)
  assert.match(code, /transportDiagnostics\(transport\)/u)
  assert.match(code, /failed\$\{outcome\.diagnostics \?\? ""\}/u)
})

test('localized prompt titles key the real upstream prompt names', async () => {
  // The '/' menu labels each prompt with titles[name] ?? title ?? name, so a key
  // that does not match `prompts/list` degrades to raw English with no error.
  // Upstream renamed this one to `compare_application_versions`; pin the keys to
  // the names the installed package actually serves.
  const client=await readFile(new URL('../lib/client.js', import.meta.url),'utf8')
  const literal=/const titles = \{([^}]*)\}/.exec(client)
  assert.ok(literal,'client.js no longer declares a titles map')
  const keys=[...literal[1].matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*:/g)].map(m=>m[1])
  assert.equal(keys.length,6)
  assert.ok(keys.includes('compare_application_versions'))
  assert.ok(!keys.includes('compare_versions'))
  const source=await readAllDist()
  for(const key of keys) assert.ok(source.includes(key),`upstream does not serve prompt ${key}`)
})

test('disabled plugin never mounts a server or skill', async () => {
 await plugin.apply({skills:{register(){throw Error('unexpected registration')}},plugin(){throw Error('unexpected launch')}},plugin.Config({enabled:false}))
})

/** Skills service double that records registrations and disposals. */
function skillsDouble() {
  const state = { registered: 0, disposed: 0, skill: undefined }
  return {
    state,
    register(skill) { state.registered += 1; state.skill = skill; return () => { state.disposed += 1 } },
  }
}

test('the skill registers once no matter how many agents unlock', () => {
  const skills = skillsDouble()
  const lifespan = plugin.createSkillLifespan(skills, { name: 'reverse-engineer-anything' })
  lifespan.onUnlock()
  lifespan.onUnlock()
  lifespan.onUnlock()
  assert.equal(skills.state.registered, 1)
  assert.equal(lifespan.isRegistered, true)
  assert.equal(skills.state.skill.name, 'reverse-engineer-anything')
})

test('the skill is released when the last agent relocks', () => {
  const skills = skillsDouble()
  const lifespan = plugin.createSkillLifespan(skills, { name: 'x' })
  lifespan.onUnlock()
  // One agent still has the catalog revealed: the skill must stay.
  lifespan.onRelock({ unlockedCount: 1 })
  assert.equal(skills.state.disposed, 0)
  assert.equal(lifespan.isRegistered, true)
  lifespan.onRelock({ unlockedCount: 0 })
  assert.equal(skills.state.disposed, 1)
  assert.equal(lifespan.isRegistered, false)
})

test('a relock with no gate yet still releases the skill', () => {
  // installGate can run the hook before the handle is assigned, so the hook must
  // treat an absent gate as "no agent revealed" rather than throwing.
  const skills = skillsDouble()
  const lifespan = plugin.createSkillLifespan(skills, { name: 'x' })
  lifespan.onUnlock()
  lifespan.onRelock(undefined)
  assert.equal(skills.state.disposed, 1)
})

test('unlock after a release registers the skill again', () => {
  const skills = skillsDouble()
  const lifespan = plugin.createSkillLifespan(skills, { name: 'x' })
  lifespan.onUnlock()
  lifespan.onRelock({ unlockedCount: 0 })
  lifespan.onUnlock()
  assert.equal(skills.state.registered, 2)
  assert.equal(lifespan.isRegistered, true)
})

test('a throwing disposer does not wedge the skill lifespan', () => {
  const skills = {
    register() { return () => { throw new Error('skills registry gone') } },
  }
  const lifespan = plugin.createSkillLifespan(skills, { name: 'x' })
  lifespan.onUnlock()
  lifespan.onRelock({ unlockedCount: 0 })
  assert.equal(lifespan.isRegistered, false)
  // Re-registering must still work after the failed release.
  lifespan.onUnlock()
  assert.equal(lifespan.isRegistered, true)
})

test('a skill service returning a disposer object is handled', () => {
  let disposed = 0
  const lifespan = plugin.createSkillLifespan({ register: () => ({ dispose() { disposed += 1 } }) }, { name: 'x' })
  lifespan.onUnlock()
  lifespan.onRelock({ unlockedCount: 0 })
  assert.equal(disposed, 1)
  assert.equal(lifespan.isRegistered, false)
})

test('category config defaults keep upstream behavior', () => {
  const config = plugin.Config({})
  assert.deepEqual(config.defaultCategories, ['all'])
  assert.deepEqual(config.keywordCategories, ['native'])
  assert.equal(config.modelLoader, false)
  assert.equal(config.loaderMaxPerCall, 3)
  assert.deepEqual(config.alwaysDeny, [])
  assert.throws(() => plugin.Config({ loaderMaxPerCall: 0 }))
})

/** A plugin context just rich enough for apply() under lazy exposure. */
function applyCtx() {
  const state = { tools: [], logs: [], plugins: 0, skills: 0 }
  const ctx = {
    skills: { register() { state.skills += 1; return () => {} } },
    logger: { info(text) { state.logs.push(text) }, warn() {} },
    tools: {
      schemas: () => [],
      register(definition) { state.tools.push(definition.name); return () => {} },
      restrict: () => () => {},
    },
    agents: { list: () => [] },
    on: () => () => {},
    plugin() { state.plugins += 1; return Promise.resolve() },
    inject() {},
    effect(fn) { return fn() },
  }
  return { ctx, state }
}

test('an unknown category in any list stops activation, naming the field, before any side effect', async () => {
  for (const field of ['defaultCategories', 'keywordCategories', 'alwaysDeny']) {
    const { ctx, state } = applyCtx()
    await assert.rejects(
      plugin.apply(ctx, plugin.Config({ [field]: ['native', 'nativ'] })),
      (error) => error.message.includes(field) && error.message.includes('"nativ"') && error.message.includes('Known: native'),
      field,
    )
    assert.equal(state.plugins, 0, field + ': nothing was mounted')
  }
})

test('defaultCategories must not be empty and alwaysDeny must not hide everything', async () => {
  const { ctx } = applyCtx()
  await assert.rejects(plugin.apply(ctx, plugin.Config({ defaultCategories: [] })), /defaultCategories must name at least one/u)
  await assert.rejects(plugin.apply(ctx, plugin.Config({ alwaysDeny: ['all'] })), /alwaysDeny cannot contain "all"/u)
  // Case does not hide a bad id from validation.
  await assert.rejects(plugin.apply(ctx, plugin.Config({ defaultCategories: ['Native', 'FOO'] })), /defaultCategories/u)
  await plugin.apply(applyCtx().ctx, plugin.Config({ defaultCategories: ['Native'], keywordCategories: [], alwaysDeny: ['capture'] }))
})

test('modelLoader true registers the loader tools, and the log names the default categories', async () => {
  const { ctx, state } = applyCtx()
  await plugin.apply(ctx, plugin.Config({ modelLoader: true, defaultCategories: ['native', 'android'] }))
  assert.deepEqual(state.tools.sort(), ['rea_load', 'rea_unload'])
  assert.ok(state.logs.some((line) => line.includes('reveals native, android')), state.logs.join('\n'))
})

test('the loader tools are off by default, and exposure always registers none even when on', async () => {
  const off = applyCtx()
  await plugin.apply(off.ctx, plugin.Config({}))
  assert.deepEqual(off.state.tools, [])
  const always = applyCtx()
  await plugin.apply(always.ctx, plugin.Config({ exposure: 'always', modelLoader: true }))
  assert.deepEqual(always.state.tools, [])
})

test('the skill follows partial reveals: registered on the first, released after the last relock', () => {
  const skills = skillsDouble()
  const lifespan = plugin.createSkillLifespan(skills, { name: 'x' })
  const registry = new Map()
  const ctx = {
    tools: {
      schemas: () => [{ name: 'mcp__rea__n1' }, { name: 'mcp__rea__w1' }],
      restrict: (filter) => { const token = {}; registry.set(token, filter); return () => registry.delete(token) },
    },
  }
  const holder = {}
  const gate = new ReaVisibilityGate(ctx, 'rea', { warn() {} }, () => lifespan.onUnlock(), {
    onRelock: () => lifespan.onRelock(holder.gate),
    categoryOf: (name) => (name === 'n1' ? 'native' : 'web'),
  })
  holder.gate = gate
  const agent = (id) => ({ id, ctx: { tools: { restrict: (filter) => ctx.tools.restrict(filter) } }, session: { snapshotEvents: () => [] } })
  const one = agent('one')
  const two = agent('two')
  gate.reveal(one, ['native'])
  gate.reveal(two, ['web'])
  assert.equal(skills.state.registered, 1, 'registered once for two partial agents')
  gate.reveal(one, ['all'])
  assert.equal(skills.state.registered, 1, 'partial -> all is not a new unlock')
  gate.relock(one)
  assert.equal(lifespan.isRegistered, true, 'the other agent still sees REA tools')
  gate.setCategories(two, [])
  assert.equal(skills.state.disposed, 1)
  assert.equal(lifespan.isRegistered, false)
})

test('defaultCategories that alwaysDeny leaves nothing of is rejected, partial overlap is fine', async () => {
  await assert.rejects(
    plugin.apply(applyCtx().ctx, plugin.Config({ defaultCategories: ['capture'], alwaysDeny: ['capture'] })),
    /defaultCategories.*alwaysDeny/u,
  )
  await assert.rejects(
    plugin.apply(applyCtx().ctx, plugin.Config({ defaultCategories: ['Capture', 'capture'], alwaysDeny: ['capture'] })),
    /defaultCategories.*alwaysDeny/u,
  )
  await plugin.apply(applyCtx().ctx, plugin.Config({ defaultCategories: ['native', 'capture'], alwaysDeny: ['capture'] }))
  await plugin.apply(applyCtx().ctx, plugin.Config({ defaultCategories: ['all'], alwaysDeny: ['capture'] }))
})

test('alwaysDeny under exposure always is reported, since nothing can mask it there', async () => {
  const { ctx } = applyCtx()
  const warnings = []
  ctx.logger.warn = (text) => warnings.push(text)
  await plugin.apply(ctx, plugin.Config({ exposure: 'always', alwaysDeny: ['capture'] }))
  assert.ok(warnings.some((text) => /alwaysDeny/u.test(text) && /exposure: lazy/u.test(text)), warnings.join('\n'))
  const quiet = applyCtx()
  const none = []
  quiet.ctx.logger.warn = (text) => none.push(text)
  await plugin.apply(quiet.ctx, plugin.Config({ exposure: 'always' }))
  assert.deepEqual(none, [])
})

test('the Node gate is the pinned REA release range, so the launcher is never the first to refuse', async () => {
  const rea = plugin.upstreamManifest()
  const own = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  // One range in two places that can be checked mechanically: the launcher's own
  // engines.node (read at runtime) and this package's engines.node, which npm
  // cannot derive and therefore pins here. A literal gate in the code would be
  // the third place and drifted before: 24.21.0 passed it and was refused by
  // `REA requires Node.js ...` after activation had already succeeded.
  assert.equal(plugin.upstreamNodeRange(), rea.engines.node)
  assert.equal(own.engines.node, rea.engines.node)
  // The gap releases: what DSH's desktop app embeds, and the nearest 22.x below
  // the floor. Both must stop at the plugin's own check, naming the requirement.
  for (const version of ['22.23.2', '24.21.0']) {
    assert.throws(() => plugin.assertSupportedNode(version), (error) => {
      assert.ok(error.message.includes(rea.engines.node), error.message)
      assert.ok(error.message.includes(version), error.message)
      assert.match(error.message, /nodeCommand/u)
      return true
    })
    assert.throws(() => plugin.launcherConfig(plugin.Config({}), { node: version }), new RegExp(version.replace(/\./g, '\\.'), 'u'))
  }
  // Every floor and the range above it stay accepted, so the gate cannot become
  // a blanket refusal of the releases REA does support.
  for (const version of ['22.23.4', '22.24.0', '24.22.1', '24.23.0', '26.12.1', '27.0.0']) {
    assert.doesNotThrow(() => plugin.assertSupportedNode(version), version)
    assert.equal(plugin.launcherConfig(plugin.Config({}), { node: version }).command, process.execPath, version)
  }
  // An explicit nodeCommand names its own runtime, and failOnStartupError: false
  // asks for a bridge that starts with no catalog instead of a failed
  // activation: neither is judged against this process.
  assert.match(plugin.launcherConfig(plugin.Config({ nodeCommand: 'C:/node/node.exe' }), { node: '24.21.0' }).command, /node\.exe$/u)
  assert.equal(plugin.launcherConfig(plugin.Config({ failOnStartupError: false }), { node: '24.21.0' }).failOnStartupError, false)
})
