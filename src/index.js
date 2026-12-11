const http = require('https')
const fs = require('fs')
const cp = require('child_process')
const { ping, ServerAdvertisement } = require('bedrock-protocol')
const { join, resolve } = require('path')
const debug = process.env.CI ? console.debug : require('debug')('minecraft-bedrock-server')
const https = require('https')
const helpers = require('./helper')

const serversJsonURL = 'https://net-secondary.web.minecraft-services.net/api/v1.0/download/links'

function head (url) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'HEAD', timeout: 1000 }, resolve)
    req.on('error', reject)
    req.on('timeout', () => { req.destroy(); debug('HEAD request timeout'); reject(new Error('timeout')) })
    req.end()
  })
}

function get (url, outPath) {
  const file = fs.createWriteStream(outPath)
  return new Promise((resolve, reject) => {
    https.get(url, { timeout: 1000 * 20 }, response => {
      if (response.statusCode !== 200) return reject(new Error('Server returned code ' + response.statusCode))
      response.pipe(file)
      file.on('finish', () => {
        file.close()
        resolve()
      })
    })
  })
}

async function getLatestVersions () {
  const json = await fetch(serversJsonURL).then(res => res.json())
  const links = json.result.links

  function forOS (os) {
    const entry = links.find(link => link.downloadType === os)
    if (!entry) return null
    const url = entry.downloadUrl
    const version4 = url.match(/bedrock-server-(\d+\.\d+\.\d+\.\d+)\.zip/)[1]
    const version3 = version4.split('.').slice(0, 3).join('.')
    return { version4, version3, url }
  }

  return {
    linux: forOS('serverBedrockLinux'),
    windows: forOS('serverBedrockWindows'),
    macos: forOS('serverBedrockMacOS'),
    preview: {
      linux: forOS('serverBedrockPreviewLinux'),
      windows: forOS('serverBedrockPreviewWindows'),
      macos: forOS('serverBedrockPreviewMacOS')
    }
  }
}

const activeDownloads = new Map()

// Download + extract vanilla server into the server directory, without touching the process cwd
function download (os, version, root, path) {
  const vp = version.split('.')
  if (vp.length < 3) {
    if (version.startsWith('1')) {
      throw new Error('minecraft-bedrock-server: A version string should contain at least 3 dots on Minecraft Bedrock Edition. Please add a .0 suffix: ' + version)
    } else if (vp.length === 2) {
      version = '1.' + version
    }
  }
  const verStr = version.split('.').slice(0, 3).join('.')
  const dir = resolve(root, path || 'bds-' + version)

  // De-duplicate concurrent downloads into the same directory
  if (activeDownloads.has(dir)) return activeDownloads.get(dir)
  const promise = downloadInto(os, version, verStr, dir)
    .finally(() => activeDownloads.delete(dir))
  activeDownloads.set(dir, promise)
  return promise
}

async function downloadInto (os, version, verStr, dir) {
  if (fs.existsSync(dir) && fs.readdirSync(dir).length > 1) {
    debug('Already downloaded', version)
    return { version: verStr, path: dir }
  }
  fs.mkdirSync(dir, { recursive: true })

  const url = (os, version) => `https://www.minecraft.net/bedrockdedicatedserver/bin-${os}/bedrock-server-${version}.zip`

  let found = false

  // Find the latest server build for version (major.minor.patch.BUILD)
  const toTry = []
  for (let i = 0; i < 10; i++) toTry.push(String(i))
  for (let i = 0; i < 20; i++) toTry.push(String(i).padStart(2, '0'))

  for (const build of toTry) {
    const u = url(os, `${verStr}.${build}`)
    debug('Opening', u, Date.now())
    let ret
    try { ret = await head(u) } catch (e) { continue }
    if (ret.statusCode === 200) {
      found = u
      debug('Found server', ret.statusCode)
      break
    }
  }
  if (!found) throw Error('did not find server bin for ' + os + ' ' + version)
  console.info('🔻 Downloading', found)
  await get(found, join(dir, 'bds.zip'))
  console.info('⚡ Unzipping')
  // Unzip server
  if (process.platform === 'linux') cp.execSync('unzip -u bds.zip', { cwd: dir })
  else cp.execSync('tar -xf bds.zip', { cwd: dir })
  return { version: verStr, path: dir }
}

function eraseServer (version, options) {
  // Remove the server and try again
  const path = resolve(options.root || '.', options.path || 'bds-' + version)
  debug('Removing server', path)
  fs.rmSync(path, { recursive: true, force: true })
}

const defaultOptions = {
  'level-generator': '2',
  'server-port': '19130',
  'online-mode': 'false',
  'allow-list': 'false'
}
const internalOptions = ['path', 'root']

// Setup the server
function configure (dir, options = {}) {
  const opts = { ...defaultOptions, ...options }
  let config = fs.readFileSync(join(dir, 'server.properties'), 'utf-8')
  config = config.split('## node options')[0].trim()
  config += '\n## node options'
  config += '\nplayer-idle-timeout=1\nallow-cheats=true\ndefault-player-permission-level=operator'
  for (const o in opts) {
    if (internalOptions.includes(o)) continue
    config += `\n${o}=${opts[o]}`
  }
  fs.writeFileSync(join(dir, 'server.properties'), config)
  if (process.platform === 'linux') {
    cp.execSync('chmod +777 ./bedrock_server', { cwd: dir })
  }
}

function run (dir, inheritStdout = true) {
  const exe = process.platform === 'win32' ? 'bedrock_server.exe' : './bedrock_server'
  return cp.spawn(exe, inheritStdout ? { stdio: 'inherit', cwd: dir } : { cwd: dir })
}

async function downloadServer (version, options) {
  const platFix = {
    win32: 'win',
    windows: 'win',
    linux: 'linux',
    macos: 'darwin'
  }
  if (options.platform && !platFix[options.platform]) {
    throw new Error('Unsupported specified platform: ' + options.platform)
  }
  const platform = options.platform || process.platform
  const serverOs = platFix[platform] || 'linux'
  return download(serverOs, version, options.root || '.', options.path)
}

let lastHandle

// Run the server
async function startServer (version, onStart, options = {}) {
  const os = process.platform === 'win32' ? 'win' : process.platform
  if (os !== 'win' && os !== 'linux') {
    throw Error('unsupported os ' + os)
  }

  const ver = await download(os, version, options.root || '.', options.path)
  debug('Configuring server', ver.version)
  configure(ver.path, options)
  debug('Starting server', ver.version)
  const handle = lastHandle = run(ver.path, !onStart)
  handle.on('error', (...a) => {
    console.warn('*** THE MINECRAFT PROCESS CRASHED ***', a)
    handle.kill('SIGKILL')
  })
  if (onStart) {
    let stdout = ''
    function processLine (data) {
      stdout += data
      if (stdout.includes('Server started')) {
        onStart()
        handle.stdout.off('data', processLine)
      }
    }
    handle.stdout.on('data', processLine)
    handle.stdout.pipe(process.stdout)
    handle.stderr.pipe(process.stdout)
  }
  return handle
}

// Start the server and wait for it to be ready, with a timeout
function startServerAndWait (version, withTimeout, options) {
  if (isNaN(withTimeout)) throw Error('timeout must be a number')
  let handle
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      handle?.kill()
      reject(new Error(`Server did not start on time (${withTimeout}ms, now ${Date.now()})`))
    }, withTimeout)

    startServer(version, function onReady () {
      clearTimeout(timeout)
      resolve(handle)
    }, options).then((h) => {
      handle = h
    }).catch(reject)
  })
}

// Start the server and wait for it to be ready, with a timeout, and retry once
async function startServerAndWait2 (version, withTimeout, options) {
  try {
    return await startServerAndWait(version, withTimeout, options)
  } catch (e) {
    console.log(e)
    console.log('^ Trying once more to start server in 10 seconds...')
    lastHandle?.kill()
    await new Promise(resolve => setTimeout(resolve, 10000))
    eraseServer(version, options)
    return await startServerAndWait(version, withTimeout, options)
  }
}

function pongDetails (ad, transport) {
  const nethernet = transport === 'nethernet'
  return {
    transport,
    rawPong: ad.raw,
    advertisementVersion: nethernet ? ad.version : undefined,
    edition: ad.header,
    motd: ad.motd,
    protocolVersion: nethernet && ad.version !== 7 ? undefined : Number(ad.protocol) || undefined,
    versionName: nethernet ? (ad.version === 7 ? ad.gameVersion : undefined) : ad.version,
    playerCount: nethernet ? ad.playerCount : ad.playersOnline,
    maxPlayerCount: ad.playersMax,
    serverUniqueId: nethernet ? ad.networkId?.toString() : ad.serverId,
    motd2: ad.levelName,
    gameMode: ad.gamemode,
    gameModeNumeric: ad.gamemodeId,
    portIPv4: ad.portV4,
    portIPv6: ad.portV6
  }
}

// Retain the public RakNet packet helper, delegating the advertisement parsing.
function parsePongDetails (buffer) {
  const length = buffer.length >= 35 ? buffer.readUInt16BE(33) : 0
  const raw = buffer.subarray(35, 35 + length).toString()
  return pongDetails(new ServerAdvertisement().fromString(raw), 'raknet')
}

async function requestPong (targets, timeout) {
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)])
  try {
    return await Promise.any(targets.map(async ({ host, port, transport, httpStatus }) => {
      if (httpStatus) return requestNethernetStatus(host, port, signal)
      const ad = await ping({ host, port, transport, timeout, signal })
      if (!ad.raw) throw new Error(`Empty ${transport} advertisement`)
      return pongDetails(ad, transport)
    }))
  } catch (error) {
    throw error.errors[0]
  } finally {
    controller.abort()
  }
}

async function requestNethernetStatus (host, port, signal) {
  const response = await fetch(`http://${host}:${port}/v1/join`, {
    headers: { Accept: 'application/json' },
    redirect: 'error',
    signal
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`NetherNet status returned HTTP ${response.status}`)
  }
  const rawPong = await response.text()
  const status = JSON.parse(rawPong)
  if (!Number.isInteger(status?.protocol) || status.protocol <= 0 || typeof status.version !== 'string' || !status.version) {
    throw new Error('NetherNet status is missing protocol or version metadata')
  }
  return {
    transport: 'nethernet',
    rawPong,
    edition: 'MCPE',
    motd: status.name,
    protocolVersion: status.protocol,
    versionName: status.version,
    playerCount: status.players,
    maxPlayerCount: status.maxPlayers,
    motd2: status.level,
    gameModeNumeric: status.gameType
  }
}

async function getPongDetails (version, options = { 'server-port': 19130, 'server-portv6': 19133 }) {
  const { timeout = 1000 * 60 * 5, pingTimeout = 5000, pongRetries = 15, ...serverOptions } = options
  const port = Number(options['server-port'])
  if (!port) throw new Error('Server port is required')
  if (!Number.isInteger(pongRetries) || pongRetries < 1) throw new Error('pongRetries must be a positive integer')
  const handle = await startServerAndWait(version, timeout, serverOptions)
  try {
    const directory = resolve(serverOptions.root || '.', serverOptions.path || 'bds-' + version)
    const properties = fs.readFileSync(join(directory, 'server.properties'), 'utf8')
    const transport = [...properties.matchAll(/^transport\s*=\s*(\w+)/gm)].at(-1)?.[1]
    if (transport && !['raknet', 'nethernet'].includes(transport)) throw new Error(`Unsupported server transport: ${transport}`)
    const targets = []
    const port6 = Number(options['server-portv6'])
    // When the property is absent, the server's default depends on its version.
    if (transport !== 'nethernet') {
      targets.push({ port, host: '127.0.0.1', transport: 'raknet' })
      if (port6) targets.push({ port: port6, host: '::1', transport: 'raknet' })
    }
    if (transport !== 'raknet') {
      targets.push({ port, host: '127.0.0.1', transport: 'nethernet', httpStatus: true })
      targets.push({ port: 7551, host: '127.0.0.1', transport: 'nethernet' })
    }
    let lastError
    for (let attempt = 0; attempt < pongRetries; attempt++) {
      try {
        return await requestPong(targets, pingTimeout)
      } catch (error) {
        lastError = error
      }
    }
    const targetInfo = targets.map(({ transport, host, port, httpStatus }) => `${transport} ${httpStatus ? 'HTTP' : 'UDP'} [${host}]:${port}`).join(', ')
    throw new Error(`${lastError.message} (targets: ${targetInfo}, attempts: ${pongRetries})`)
  } finally {
    handle.kill()
  }
}

class BedrockVanillaServer {
  constructor (path, version, options) {
    this.path = path || '.'
    this.version = version
    this.options = options
    helpers.injectServerHelpers(this)
  }

  async startAndWaitReady (timeout = 1000 * 60 * 5) {
    this.activeHandle = await startServerAndWait(this.version, timeout, this.options)
    this.activeHandle.stop = () => this.stop()
    this.activeHandle.on('exit', () => { this.activeHandle = null })
    return this.activeHandle
  }

  async stop () {
    return new Promise((resolve) => {
      if (this.activeHandle) {
        this.activeHandle.on('exit', resolve)
        this.activeHandle.stdin.write('stop\n')
        setTimeout(() => {
          this.activeHandle.kill()
          this.activeHandle = null
        }, 1000)
      } else {
        resolve()
      }
    })
  }
}

async function prepare (version, options) {
  const dl = await downloadServer(version, options || {})
  return new BedrockVanillaServer(dl.path, dl.version, options || {})
}

module.exports = { getLatestVersions, downloadServer, startServer, startServerAndWait, startServerAndWait2, getPongDetails, parsePongDetails, prepare }
