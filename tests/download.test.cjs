const {test} = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const ts = require('typescript')
const compile = source => ts.transpileModule(source, {
  compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}
}).outputText
const constants = {exports: {}}
vm.runInNewContext(compile(fs.readFileSync('src/constants.ts', 'utf8')), constants)
const source = fs.readFileSync('src/main.ts', 'utf8')
  .replace('run().catch(core.setFailed)', '') + '\nexport {downloadTool, getDownloadURL, Tools}\n'

function harness(hostArch) {
  const cache = new Map(), downloads = [], lookups = [], writes = []
  // These entries simulate binaries stored under the old host-based keys.
  cache.set('rancher/2.13.3/arm64', '/legacy/wrong-arm32')
  cache.set('rancher/2.13.3/x64', '/legacy/wrong-arm64')
  const toolCache = {
    find(name, version, arch) {
      lookups.push({name, arch})
      return cache.get(`${name}/${version}/${arch || hostArch}`) || ''
    },
    async downloadTool(url) {downloads.push(url); return `/download/${downloads.length}`},
    async extractTar(_file, destination) {return destination},
    async cacheFile(_file, target, name, version, arch) {
      writes.push({target, name, arch})
      const key = `${name}/${version}/${arch || hostArch}`
      cache.set(key, `/cache/${key}`)
      return cache.get(key)
    }
  }
  const context = {exports: {}, console: {log() {}}, require(name) {
    if (name === '@actions/tool-cache') return toolCache
    if (name === '@actions/core' || name === './http') return {}
    if (name === './constants') return constants.exports
    if (name === 'os') return {arch: () => hostArch}
    if (name === 'fs') return {mkdirSync() {}, chmodSync() {}}
    return require(name)
  }}
  vm.runInNewContext(compile(source), context)
  return {...context.exports, downloads, lookups, writes}
}

test('Rancher URLs select the actual target architecture', () => {
  const h = harness('x64')
  for (const arch of ['amd64', 'arm64']) {
    assert.equal(h.getDownloadURL('rancher', '2.13.3', arch),
      `https://github.com/rancher/cli/releases/download/v2.13.3/rancher-linux-${arch}-v2.13.3.tar.gz`)
  }
})

for (const host of ['x64', 'arm64']) {
  test(`target caches remain separate on ${host} hosts and ignore legacy entries`, async () => {
    const h = harness(host)
    const rancher = h.Tools.find(tool => tool.name === 'rancher')
    const arm = await h.downloadTool('2.13.3', 'arm64', rancher)
    const amd = await h.downloadTool('2.13.3', 'amd64', rancher)
    assert.notEqual(arm, amd)
    assert.ok(arm.endsWith('/arm64/rancher'))
    assert.ok(amd.endsWith('/x64/rancher'))
    assert.equal(h.downloads.length, 2)
    assert.equal(await h.downloadTool('2.13.3', 'arm64', rancher), arm)
    assert.equal(await h.downloadTool('2.13.3', 'amd64', rancher), amd)
    assert.equal(h.downloads.length, 2, 'verified target cache should be reused')
    assert.deepEqual(h.writes.map(entry => entry.arch), ['arm64', 'x64'])
    assert.ok(h.lookups.every(entry => entry.name === 'action-setup-kube-tools-v2-rancher'))
  })
}
