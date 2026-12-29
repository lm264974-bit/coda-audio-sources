/*!
 * @name QQ音乐云端热更音源
 * @description QQ 音乐专精云端热更音源：动态读取 GitHub routes.json 路由表，严格过滤 RS02 30 秒试听与无密钥加密容器，失败自动强刷云端配置并重试，兼容电脑 YesPlayMusic 与手机 Coda
 * @version 2.2.0
 * @author Coda Local
 */

'use strict'

const { EVENT_NAMES, request, on, send, env } = globalThis.lx

const IS_DESKTOP = env === 'desktop'

const ROUTES_URLS = [
  'https://raw.githubusercontent.com/lm264974-bit/coda-audio-sources/main/routes.json',
  'https://cdn.jsdelivr.net/gh/lm264974-bit/coda-audio-sources@main/routes.json',
  'https://fastly.jsdelivr.net/gh/lm264974-bit/coda-audio-sources@main/routes.json',
]

const ROUTES_TTL_MS = 15 * 60 * 1000
const ROUTES_FAIL_COOLDOWN_MS = 5 * 60 * 1000
const ROUTES_COLD_WAIT_MS = 600
const FORCE_REFRESH_MIN_AGE_MS = 60 * 1000

const DEFAULT_ROUTES = {
  schemaVersion: 1,
  updatedAt: '2026-12-29T14:45:00.000Z',
  tx: {
    endpoints: [
      { type: 'oiapi_kuwo', url: 'https://oiapi.net/api/Kuwo' },
      { type: 'json_get', url: 'https://cyapi.top/API/qq_music.php?apikey=1ffdf5733f5d538760e63d7e46ba17438d9f7b9dfc18c51be1109386fd74c3a1&type=json&mid={mid}&quality={q}', maxQuality: 8 },
      { type: 'vkeys_v3', url: 'https://api.vkeys.cn/music/tencent/song/link?mid={mid}&quality={q}' },
    ],
  },
}

const MOBILE_QUALITY_MAP = {
  '128k': [6],
  '192k': [8],
  '320k': [8],
  flac: [10],
  flac24bit: [10],
  '24bit': [10],
  hires: [10],
  master: [14],
  jymaster: [14],
}

// Desktop hosts (e.g. YesPlayMusic luoxue.js) make a single call without multi-round stepping,
// and map "最好音质" to flac24bit: cascade down automatically so every song resolves in one shot.
const DESKTOP_QUALITY_MAP = {
  '128k': [6],
  '192k': [8, 6],
  '320k': [8, 6],
  flac: [10, 8, 6],
  flac24bit: [14, 10, 8, 6],
  '24bit': [14, 10, 8, 6],
  hires: [14, 10, 8, 6],
  master: [14, 10, 8, 6],
  jymaster: [14, 10, 8, 6],
}

const CODE_TO_NAME = {
  6: '128k',
  8: '320k',
  10: 'flac',
  14: 'master',
}

const CACHE_TTL_MS = 15 * 60 * 1000
const CACHE_MAX = 200

let activeRoutes = DEFAULT_ROUTES
let routesLoadedAt = 0
let routesLastAttemptAt = 0
let routesFromRemote = false
let routesInflight = null

const cache = new Map()
const inflight = new Map()

function safeSetTimeout(fn, ms) {
  return typeof setTimeout === 'function' ? setTimeout(fn, ms) : null
}

function safeClearTimeout(id) {
  if (id != null && typeof clearTimeout === 'function') clearTimeout(id)
}

function getHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return ''
  const target = String(name).toLowerCase()
  const keys = Object.keys(headers)
  for (let i = 0; i < keys.length; i += 1) {
    if (keys[i].toLowerCase() === target) return String(headers[keys[i]] || '')
  }
  return ''
}

function parseJsonBody(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw)
    } catch (_) {
      return null
    }
  }
  return null
}

function extractByPath(obj, pathStr) {
  if (!obj || typeof obj !== 'object' || !pathStr) return ''
  const parts = String(pathStr).split('.')
  let cur = obj
  for (let i = 0; i < parts.length; i += 1) {
    if (cur == null || typeof cur !== 'object') return ''
    cur = cur[parts[i]]
  }
  return typeof cur === 'string' ? cur : ''
}

function extractUrl(data, preferredField) {
  if (!data) return ''
  if (typeof data === 'string') return data
  if (preferredField) {
    const byPath = extractByPath(data, preferredField)
    if (byPath) return byPath
  }
  if (typeof data.url === 'string') return data.url
  if (data.data) {
    if (typeof data.data === 'string') return data.data
    if (typeof data.data.url === 'string') return data.data.url
  }
  return ''
}

function fillTemplate(tpl, vars) {
  return String(tpl || '').replace(/\{([a-zA-Z0-9_]+)\}/g, (_, k) => (
    vars[k] !== undefined && vars[k] !== null ? encodeURIComponent(String(vars[k])) : ''
  ))
}

function isEncryptedWithoutKey(url) {
  const s = String(url || '').trim()
  if (/#coda-ekey=/i.test(s)) return false
  return /\.(?:mflac|mgg|mmp4|qmc\d*|kwm|ncm|kgm|kgma|vpr)(?:\?|$)/i.test(s)
}

function isPlayableUrl(url) {
  if (typeof url !== 'string') return false
  const s = url.trim()
  if (!/^https?:\/\//i.test(s)) return false
  if (/(?:^|\/)(?:RS02|C200)/i.test(s)) return false
  if (/[?&](?:fromtag=preview|trial=1)(?:&|$)/i.test(s)) return false
  if (isEncryptedWithoutKey(s)) return false
  return true
}

function normalizeUrl(url) {
  const s = String(url || '').trim()
  if (IS_DESKTOP) return s
  if (/^http:\/\/(?:(?:ws|isure|aqqmusic|dl)\.stream\.qqmusic\.qq\.com|(?:kw|car)-[a-z0-9-]+\.kuwo\.cn)\//i.test(s)) {
    return 'https://' + s.slice(7)
  }
  return s
}

function lxRequest(url, options, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false
    const limit = timeoutMs || 6000
    const timer = safeSetTimeout(() => {
      if (!settled) {
        settled = true
        reject(new Error('请求超时'))
      }
    }, limit)

    const opts = Object.assign(
      {
        method: 'GET',
        timeout: limit,
        headers: {
          'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
          Accept: 'application/json',
        },
      },
      options || {}
    )

    request(url, opts, (err, resp, body) => {
      if (settled) return
      settled = true
      safeClearTimeout(timer)
      if (err) return reject(err)
      resolve({ resp: resp || {}, body: body !== undefined ? body : resp && resp.body })
    })
  })
}

function firstFulfilled(promises) {
  return new Promise((resolve, reject) => {
    let remaining = promises.length
    const errors = []
    if (!remaining) return reject(new Error('无可用镜像'))
    for (let i = 0; i < promises.length; i += 1) {
      Promise.resolve(promises[i]).then(
        (val) => resolve(val),
        (err) => {
          errors[i] = (err && err.message) || String(err)
          remaining -= 1
          if (remaining === 0) reject(new Error(errors.filter(Boolean).join('；')))
        }
      )
    }
  })
}

function isRoutesFreshEnough(candidate, current) {
  const candTs = Date.parse((candidate && candidate.updatedAt) || '')
  const curTs = Date.parse((current && current.updatedAt) || '')
  if (Number.isFinite(curTs) && (!Number.isFinite(candTs) || candTs < curTs)) {
    return false
  }
  return true
}

async function fetchOneRoutesUrl(url, bust, timeoutMs) {
  const { resp, body } = await lxRequest(
    url + bust,
    {
      method: 'GET',
      headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
    },
    timeoutMs
  )
  if (Number(resp.statusCode || 0) !== 200) {
    throw new Error(`HTTP ${resp.statusCode || 0}`)
  }
  const parsed = parseJsonBody(body)
  if (!parsed || !parsed.tx || !Array.isArray(parsed.tx.endpoints) || !parsed.tx.endpoints.length) {
    throw new Error('routes.json 格式无效')
  }
  if (!isRoutesFreshEnough(parsed, activeRoutes)) {
    throw new Error('routes.json 版本过旧')
  }
  return parsed
}

async function fetchRemoteRoutes(forceBust) {
  const bust = forceBust ? `?_t=${Date.now()}` : ''
  try {
    return await fetchOneRoutesUrl(ROUTES_URLS[0], bust, 1800)
  } catch (_) {
    // fallback to CDN mirrors only if raw.githubusercontent.com fails, times out, or is stale
  }
  try {
    return await firstFulfilled(
      ROUTES_URLS.slice(1).map((u) => fetchOneRoutesUrl(u, bust, 2500))
    )
  } catch (_) {
    return null
  }
}

function refreshRoutesInBackground(forceBust) {
  if (routesInflight) return routesInflight
  routesLastAttemptAt = Date.now()
  routesInflight = (async () => {
    try {
      const remote = await fetchRemoteRoutes(Boolean(forceBust))
      if (remote && isRoutesFreshEnough(remote, activeRoutes)) {
        activeRoutes = remote
        routesLoadedAt = Date.now()
        routesFromRemote = true
      } else if (!routesLoadedAt) {
        routesLoadedAt = Date.now()
      }
      return activeRoutes
    } catch (_) {
      if (!routesLoadedAt) routesLoadedAt = Date.now()
      return activeRoutes
    } finally {
      routesInflight = null
    }
  })()
  return routesInflight
}

async function getRoutes(forceRefresh) {
  const now = Date.now()
  if (!forceRefresh) {
    if (routesLoadedAt > 0) {
      if (
        (routesFromRemote && now - routesLoadedAt >= ROUTES_TTL_MS) ||
        (!routesFromRemote && now - routesLastAttemptAt >= ROUTES_FAIL_COOLDOWN_MS)
      ) {
        refreshRoutesInBackground(false)
      }
      return activeRoutes
    }

    await new Promise((resolve) => {
      let done = false
      const timer = safeSetTimeout(() => {
        if (!done) {
          done = true
          if (!routesLoadedAt) routesLoadedAt = Date.now()
          resolve()
        }
      }, ROUTES_COLD_WAIT_MS)
      refreshRoutesInBackground(false).then(
        () => {
          if (!done) {
            done = true
            safeClearTimeout(timer)
            resolve()
          }
        },
        () => {
          if (!done) {
            done = true
            safeClearTimeout(timer)
            resolve()
          }
        }
      )
    })
    return activeRoutes
  }

  if (now - routesLastAttemptAt >= FORCE_REFRESH_MIN_AGE_MS) {
    await refreshRoutesInBackground(true)
  }
  return activeRoutes
}

function normalizeMatchText(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]|（[^）]*）|【[^】]*】/g, '')
    .replace(/[\s\-_'".,!?/\\·、，。！？:：]+/g, '')
}

function hasSpecialVersionTag(raw) {
  return /(?:live|现场|伴奏|instrumental|dj|remix|翻唱|cover|钢琴|piano|铃声|电音)/i.test(String(raw || ''))
}

function splitArtists(raw) {
  return String(raw || '')
    .toLowerCase()
    .split(/[,/&、;|]+/)
    .map((x) => x.replace(/\s+/g, '').trim())
    .filter(Boolean)
}

function matchesKuwoTrack(data, reqName, reqSinger) {
  if (!data || typeof data !== 'object') return false
  const reqNorm = normalizeMatchText(reqName)
  if (!reqNorm) return false
  const title = String(data.song || data.name || '').trim()
  const normTitle = normalizeMatchText(title)
  if (!normTitle) return false
  if (!hasSpecialVersionTag(reqName) && hasSpecialVersionTag(title)) return false
  if (normTitle !== reqNorm && normTitle.indexOf(reqNorm) !== 0 && reqNorm.indexOf(normTitle) !== 0) {
    return false
  }
  const reqArtists = splitArtists(reqSinger)
  if (!reqArtists.length) return true
  const candSinger = String(data.singer || data.artist || '').toLowerCase().replace(/\s+/g, '')
  if (!candSinger) return false
  for (let i = 0; i < reqArtists.length; i += 1) {
    if (candSinger.indexOf(reqArtists[i]) >= 0 || reqArtists[i].indexOf(candSinger) >= 0) {
      return true
    }
  }
  return false
}

function pickKuwoBrIndex(types, qualityCode) {
  if (!Array.isArray(types) || !types.length) return 0
  if (qualityCode >= 10) {
    let bestIdx = 0
    let bestBr = -1
    for (let i = 0; i < types.length; i += 1) {
      const t = types[i]
      if (!t || String(t.format || '').toLowerCase() !== 'flac') continue
      const br = Number(t.bitrate || 0)
      if (br > bestBr) {
        bestBr = br
        bestIdx = i + 1
      }
    }
    return bestIdx
  }
  if (qualityCode === 8) {
    for (let i = 0; i < types.length; i += 1) {
      const t = types[i]
      if (t && String(t.format || '').toLowerCase() === 'mp3' && Number(t.bitrate || 0) >= 320) return i + 1
    }
    for (let i = 0; i < types.length; i += 1) {
      const t = types[i]
      if (t && String(t.format || '').toLowerCase() === 'flac') return i + 1
    }
    for (let i = 0; i < types.length; i += 1) {
      const t = types[i]
      if (t && String(t.format || '').toLowerCase() === 'mp3') return i + 1
    }
    return 0
  }
  for (let i = 0; i < types.length; i += 1) {
    const t = types[i]
    if (t && String(t.format || '').toLowerCase() === 'mp3' && Number(t.bitrate || 0) >= 128) return i + 1
  }
  for (let i = 0; i < types.length; i += 1) {
    const t = types[i]
    const fmt = String((t && t.format) || '').toLowerCase()
    if (fmt === 'mp3' || fmt === 'flac' || fmt === 'ogg') return i + 1
  }
  return 0
}

function isKuwoFlac(data, url) {
  return String((data && data.format) || '').toLowerCase() === 'flac' || /\.flac(?:\?|$)/i.test(String(url || ''))
}

async function verifyKuwoUrlAlive(normalizedUrl) {
  try {
    const { resp } = await lxRequest(
      normalizedUrl,
      {
        method: 'HEAD',
        headers: {
          'User-Agent': 'Mozilla/5.0',
        },
      },
      2000
    )
    const status = Number(resp.statusCode || 0)
    if (status !== 200 && status !== 206) return false
    const cl = Number(getHeader(resp.headers, 'content-length') || 0)
    if (cl > 0 && cl < 100000) return false
    return true
  } catch (_) {
    return false
  }
}

async function queryOiapiKuwo(ep, musicInfo, qualityCode) {
  const reqName = String((musicInfo && (musicInfo.name || musicInfo.title)) || '').trim()
  if (!reqName) throw new Error('无歌名，跳过酷我')
  const reqSinger = String((musicInfo && (musicInfo.singer || musicInfo.artist)) || '').trim()
  const keywords = reqSinger ? [`${reqName} ${reqSinger}`, `${reqSinger} ${reqName}`] : [reqName]
  const baseUrl = String((ep && ep.url) || 'https://oiapi.net/api/Kuwo').trim()
  const sep = baseUrl.indexOf('?') >= 0 ? '&' : '?'
  const wantLossless = qualityCode >= 10
  let anyMatched = false

  for (let k = 0; k < keywords.length; k += 1) {
    const keyword = keywords[k]
    const fetchJson = async (extra) => {
      const { resp, body } = await lxRequest(`${baseUrl}${sep}msg=${encodeURIComponent(keyword)}&n=1${extra}`, { method: 'GET' }, 3500)
      const status = Number(resp.statusCode || 0)
      if (status && (status < 200 || status >= 300)) throw new Error(`酷我HTTP ${status}`)
      return parseJsonBody(body)
    }

    let candidateUrl = ''
    let data = null
    let br1Tried = false
    if (wantLossless) {
      br1Tried = true
      const first = await fetchJson('&br=1').catch(() => null)
      const fd = first && first.data
      if (first && Number(first.code) === 1 && fd && matchesKuwoTrack(fd, reqName, reqSinger)) {
        anyMatched = true
        if (isPlayableUrl(fd.url) && isKuwoFlac(fd, fd.url)) {
          candidateUrl = fd.url
        } else if (typeof fd === 'object') {
          data = fd
        }
      } else if (first && Number(first.code) === 1 && fd && typeof fd === 'object') {
        data = fd
      }
    }

    if (!candidateUrl && (!data || !Array.isArray(data.types) || !data.types.length)) {
      const listRes = await fetchJson('').catch(() => null)
      if (listRes && Number(listRes.code) === 1 && listRes.data) {
        data = listRes.data
      }
    }

    if (!candidateUrl && data && matchesKuwoTrack(data, reqName, reqSinger)) {
      anyMatched = true
      if (!wantLossless) {
        if (isPlayableUrl(data.url)) {
          candidateUrl = data.url
        } else {
          const idx = pickKuwoBrIndex(data.types, qualityCode)
          if (idx > 0) {
            const r2 = await fetchJson(`&br=${idx}`).catch(() => null)
            const d2 = r2 && r2.data
            if (r2 && Number(r2.code) === 1 && d2 && matchesKuwoTrack(d2, reqName, reqSinger) && isPlayableUrl(d2.url)) {
              candidateUrl = d2.url
            }
          }
        }
      } else {
        if (isPlayableUrl(data.url) && isKuwoFlac(data, data.url)) {
          candidateUrl = data.url
        } else {
          const idx = pickKuwoBrIndex(data.types, qualityCode)
          if (idx > 0 && (!br1Tried || idx !== 1)) {
            const r2 = await fetchJson(`&br=${idx}`).catch(() => null)
            const d2 = r2 && r2.data
            if (r2 && Number(r2.code) === 1 && d2 && matchesKuwoTrack(d2, reqName, reqSinger) && isPlayableUrl(d2.url) && isKuwoFlac(d2, d2.url)) {
              candidateUrl = d2.url
            }
          }
        }
      }
    }

    if (candidateUrl) {
      const finalUrl = normalizeUrl(candidateUrl)
      if (await verifyKuwoUrlAlive(finalUrl)) {
        return finalUrl
      }
    }
  }

  throw new Error(anyMatched ? '酷我链接已过期或无目标音质流' : '酷我严格匹配无结果')
}

async function fetchEndpoints(endpoints, mid, musicInfo, qualityCode) {
  const qName = CODE_TO_NAME[qualityCode] || 'flac'
  const name = String((musicInfo && (musicInfo.name || musicInfo.title)) || '').trim()
  const singer = String((musicInfo && (musicInfo.singer || musicInfo.artist)) || '').trim()
  const errors = []

  for (let i = 0; i < endpoints.length; i += 1) {
    const ep = endpoints[i]
    if (!ep || !ep.url) continue
    if (ep.maxQuality && qualityCode > ep.maxQuality) continue
    if (ep.type === 'oiapi_kuwo') {
      try {
        return await queryOiapiKuwo(ep, musicInfo, qualityCode)
      } catch (e) {
        errors.push(`线路${i + 1}: ${(e && e.message) || String(e)}`)
        continue
      }
    }
    if (ep.type !== 'vkeys_v3' && ep.type !== 'vkeys_v2' && ep.type !== 'json_get') {
      continue
    }
    try {
      const targetUrl = fillTemplate(ep.url, {
        mid: mid,
        q: qualityCode,
        quality: qName,
        name: name,
        singer: singer,
      })
      const headers = Object.assign(
        {
          'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
          Accept: 'application/json',
        },
        ep.headers || {}
      )
      const { body } = await lxRequest(targetUrl, { method: 'GET', headers: headers }, 4500)
      const data = parseJsonBody(body)
      const url = extractUrl(data, ep.urlField)
      if (isPlayableUrl(url)) {
        if (qualityCode >= 10 && /\.(?:m4a|aac|mp3)(?:\?|$)/i.test(url)) {
          errors.push(`线路${i + 1}: 非无损格式`)
        } else {
          return normalizeUrl(url)
        }
      } else if (url && /(?:^|\/)(?:RS02|C200)/i.test(url)) {
        errors.push(`线路${i + 1}: 仅返回试听/低码片段`)
      } else if (url && isEncryptedWithoutKey(url)) {
        errors.push(`线路${i + 1}: 无密钥加密文件`)
      } else {
        const msg = (data && (data.message || data.msg)) || '未返回播放地址'
        errors.push(`线路${i + 1}: ${msg}`)
      }
    } catch (e) {
      errors.push(`线路${i + 1}: ${(e && e.message) || String(e)}`)
    }
  }
  throw new Error(errors.join('；') || '无可用 QQ 音乐线路')
}

async function resolveWithRoutes(routes, mid, musicInfo, codes) {
  const endpoints = (routes && routes.tx && Array.isArray(routes.tx.endpoints) && routes.tx.endpoints.length)
    ? routes.tx.endpoints
    : DEFAULT_ROUTES.tx.endpoints
  let lastError = null
  for (let i = 0; i < codes.length; i += 1) {
    try {
      return await fetchEndpoints(endpoints, mid, musicInfo, codes[i])
    } catch (e) {
      lastError = e
    }
  }
  throw lastError || new Error('QQ 音乐解析失败')
}

function pruneCache() {
  const now = Date.now()
  for (const [k, v] of cache) {
    if (v.expire <= now) cache.delete(k)
  }
  while (cache.size > CACHE_MAX) {
    const first = cache.keys().next()
    if (first.done) break
    cache.delete(first.value)
  }
}

async function resolveTxUrl(musicInfo, quality) {
  const mid = String(
    (musicInfo && (musicInfo.songmid || musicInfo.strMediaMid || musicInfo.mediaMid || musicInfo.id)) || ''
  ).trim()
  if (!mid) throw new Error('缺少 QQ 音乐歌曲 mid')

  const table = IS_DESKTOP ? DESKTOP_QUALITY_MAP : MOBILE_QUALITY_MAP
  const codes = table[quality]
  if (!codes || !codes.length) throw new Error('不支持的音质: ' + quality)

  const key = `${mid}:${IS_DESKTOP ? 'd' : 'm'}:${quality}`
  const now = Date.now()
  const hit = cache.get(key)
  if (hit && hit.expire > now) return hit.url

  if (inflight.has(key)) return inflight.get(key)

  const task = (async () => {
    const initialRoutes = await getRoutes(false)
    const prevUpdatedAt = initialRoutes && initialRoutes.updatedAt
    const prevWasRemote = routesFromRemote
    try {
      const url = await resolveWithRoutes(initialRoutes, mid, musicInfo, codes)
      cache.set(key, { url, expire: Date.now() + CACHE_TTL_MS })
      if (cache.size > CACHE_MAX) pruneCache()
      return url
    } catch (firstErr) {
      const age = Date.now() - routesLoadedAt
      if (age >= FORCE_REFRESH_MIN_AGE_MS || !prevWasRemote) {
        const freshRoutes = await getRoutes(true)
        if ((freshRoutes && freshRoutes.updatedAt !== prevUpdatedAt) || (!prevWasRemote && routesFromRemote)) {
          const retryUrl = await resolveWithRoutes(freshRoutes, mid, musicInfo, codes)
          cache.set(key, { url: retryUrl, expire: Date.now() + CACHE_TTL_MS })
          if (cache.size > CACHE_MAX) pruneCache()
          return retryUrl
        }
      }
      throw firstErr
    }
  })()

  inflight.set(key, task)
  try {
    return await task
  } finally {
    inflight.delete(key)
  }
}

on(EVENT_NAMES.request, async ({ source, action, info }) => {
  if (action !== 'musicUrl') throw new Error('不支持的操作: ' + action)
  if (source !== 'tx') throw new Error('此音源仅支持 QQ 音乐')
  return resolveTxUrl(info && info.musicInfo, info && info.type)
})

send(EVENT_NAMES.inited, {
  status: true,
  openDevTools: false,
  sources: {
    tx: {
      name: 'QQ音乐',
      type: 'music',
      actions: ['musicUrl'],
      qualitys: ['128k', '320k', 'flac', 'master'],
    },
  },
})

refreshRoutesInBackground(false)
