import * as https from 'https'

// Bound waits so a rate-limited lookup cannot stall the action indefinitely.
const maxRetries = 2
const maxWaitMs = 60000

export async function httpGet(
  url: string,
  token = '',
  attempt = 0,
  redirects = 0
): Promise<string> {
  const target = new URL(url)
  const isGitHub =
    target.protocol === 'https:' && target.hostname === 'api.github.com'
  const headers: {[key: string]: string} = {
    'User-Agent': 'yokawasa/action-setup-kube-tools',
    Accept: 'application/vnd.github+json'
  }
  if (isGitHub && token) {
    headers.Authorization = `Bearer ${token}`
  }

  return new Promise((resolve, reject) => {
    const req = https.get(url, {headers}, res => {
      const status = res.statusCode || 0
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume()
        if (redirects >= 5) {
          reject(new Error('Too many redirects resolving latest version'))
          return
        }
        const next = new URL(res.headers.location, url)
        // Never forward credentials across origins, including redirect chains.
        httpGet(
          next.toString(),
          next.origin === target.origin ? token : '',
          attempt,
          redirects + 1
        )
          .then(resolve)
          .catch(reject)
        return
      }
      let data = ''
      res.on('error', reject)
      res.on('data', chunk => (data += chunk))
      res.on('end', () => {
        if (status >= 200 && status < 300) {
          resolve(data)
          return
        }
        const remaining = res.headers['x-ratelimit-remaining']
        const reset = res.headers['x-ratelimit-reset']
        const retryAfter = res.headers['retry-after']
        const limited =
          status === 429 ||
          (status === 403 &&
            (remaining === '0' ||
              retryAfter !== undefined ||
              /rate limit/i.test(data)))
        let delay = 1000 * Math.pow(2, attempt)
        if (retryAfter !== undefined) {
          const seconds = Number(retryAfter)
          delay = Number.isFinite(seconds)
            ? seconds * 1000
            : Date.parse(String(retryAfter)) - Date.now()
        } else if (remaining === '0' && reset !== undefined) {
          delay = Number(reset) * 1000 - Date.now() + 1000
        } else if (limited) {
          delay = maxWaitMs
        }
        if (
          isGitHub &&
          (limited || status >= 500) &&
          attempt < maxRetries &&
          Number.isFinite(delay) &&
          delay <= maxWaitMs
        ) {
          setTimeout(() => {
            httpGet(url, token, attempt + 1, redirects)
              .then(resolve)
              .catch(reject)
          }, Math.max(0, delay))
          return
        }
        const detail =
          `Request failed: ${url} (status ${status}); ` +
          `rate-limit remaining=${remaining ?? 'unknown'}, reset=${reset ??
            'unknown'}, ` +
          `retry-after=${retryAfter ?? 'unknown'}; response: ${data.slice(
            0,
            500
          )}`
        reject(new Error(token ? detail.split(token).join('***') : detail))
      })
    })
    req.on('error', reject)
  })
}
