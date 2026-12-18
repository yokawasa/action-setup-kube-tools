const {test} = require('node:test')
const assert = require('node:assert/strict')
const {EventEmitter} = require('node:events')
const fs = require('node:fs')
const vm = require('node:vm')
const ts = require('typescript')
const code = ts.transpileModule(fs.readFileSync('src/http.ts', 'utf8'), {
  compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}
}).outputText

function harness(responses) {
  const calls = [], waits = []
  const https = {get(url, options, callback) {
    calls.push({url, headers: options.headers})
    const req = new EventEmitter()
    queueMicrotask(() => {
      const response = responses.shift()
      assert.ok(response, 'unexpected extra request')
      const res = Object.assign(new EventEmitter(), {
        statusCode: response.status || 200, headers: response.headers || {}, resume() {}
      })
      callback(res)
      res.emit('data', response.body || '')
      res.emit('end')
    })
    return req
  }}
  const context = {exports: {}, require: name => {
    assert.equal(name, 'https')
    return https
  }, URL, Date, setTimeout(fn, delay) {waits.push(delay); queueMicrotask(fn)}}
  vm.runInNewContext(code, context)
  return {get: context.exports.httpGet, calls, waits}
}

test('authenticates GitHub API only', async () => {
  const h = harness([{}, {}, {}])
  await h.get('https://api.github.com/repos/org/repo/releases/latest', 'secret')
  await h.get('https://dl.k8s.io/release/stable.txt', 'secret')
  await h.get('https://api.github.com.evil.example/path', 'secret')
  assert.equal(h.calls[0].headers.Authorization, 'Bearer secret')
  assert.equal(h.calls[1].headers.Authorization, undefined)
  assert.equal(h.calls[2].headers.Authorization, undefined)
})

test('drops credentials on cross-origin redirects, even when redirected back', async () => {
  const h = harness([
    {status: 302, headers: {location: 'https://example.com/file'}},
    {status: 302, headers: {location: 'https://api.github.com/file'}}, {}
  ])
  await h.get('https://api.github.com/start', 'secret')
  assert.equal(h.calls[1].headers.Authorization, undefined)
  assert.equal(h.calls[2].headers.Authorization, undefined)
})

test('honors retry-after and retries successfully', async () => {
  const h = harness([{status: 403, headers: {'retry-after': '2'}, body: 'secondary rate limit'}, {body: 'ok'}])
  assert.equal(await h.get('https://api.github.com/latest', 'secret'), 'ok')
  assert.deepEqual(h.waits, [2000])
})

test('long rate limits fail with diagnostic details and redact the token', async () => {
  const reset = String(Math.floor(Date.now() / 1000) + 3600)
  const h = harness([{status: 403, headers: {'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset}, body: 'rate limit secret'}])
  await assert.rejects(h.get('https://api.github.com/latest', 'secret'), e => {
    assert.match(e.message, /status 403/)
    assert.ok(e.message.includes(`remaining=0, reset=${reset}`))
    assert.match(e.message, /response: rate limit \*\*\*/)
    return true
  })
  assert.equal(h.waits.length, 0)
})

test('retries transient failures at most twice', async () => {
  const h = harness([{status: 503}, {status: 503}, {status: 503}])
  await assert.rejects(h.get('https://api.github.com/latest'), /status 503/)
  assert.deepEqual(h.waits, [1000, 2000])
  assert.equal(h.calls.length, 3)
})

test('does not retry ordinary forbidden responses', async () => {
  const h = harness([{status: 403, body: 'Forbidden'}])
  await assert.rejects(h.get('https://api.github.com/latest'), /response: Forbidden/)
  assert.equal(h.calls.length, 1)
})

test('honors a near primary rate-limit reset', async () => {
  const reset = String(Math.floor(Date.now() / 1000) + 3)
  const h = harness([{status: 403, headers: {'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset}}, {}])
  await h.get('https://api.github.com/latest')
  assert.equal(h.waits.length, 1)
  assert.ok(h.waits[0] > 2000 && h.waits[0] <= 4000)
})

test('bounds repeated secondary rate limits', async () => {
  const h = harness(Array.from({length: 3}, () => ({status: 429, body: 'rate limit'})))
  await assert.rejects(h.get('https://api.github.com/latest'), /status 429/)
  assert.deepEqual(h.waits, [60000, 60000])
})
