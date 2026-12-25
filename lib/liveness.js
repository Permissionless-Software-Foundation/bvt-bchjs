/*
  Tests that check our live production infrastructure for liveness.
*/

/* global fetch, AbortController */

// Global libraries
import fs from 'node:fs'
import path, { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import BCHJS from '@psf/bch-js'
import SlpWallet from 'minimal-slp-wallet'
import shell from 'shelljs'

// Local libraries
import utils from './util.js'
// import config from '../config/index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

// let _this

const SERVERS = [
  { serverUrl: 'https://bch.fullstack.cash/v6/', testnet: false }
]

// x402 pinning service (ipfs-file-stager prod) constants.
const X402_PIN_SERVICE_URL = 'https://file-hosting.cashstack.nl'
const X402_KNOWN_STAT_CID = 'bafkreihay2cpe3lclemu5fqw3psdczobb5xpb2c56nduc7cgs7pryq5bcy'
const X402_KNOWN_STAT_SIZE = 23
const X402_REQUEST_TIMEOUT_MS = 10000
// Alarm only after this many consecutive failed runs (deploy gaps on the
// tunnel topology produce expected single-run 502 windows).
const X402_ALARM_THRESHOLD = 2

// free-bch facade: the public metadata host where /ipfs/pins and
// /ipfs/pin-status expose lighthouseStatus (the money host does not serve them).
const X402_FREE_BCH_URL = process.env.X402_FREE_BCH_URL || 'https://free-bch.fullstack.cash'
// Newest claims to inspect for mirror health on each run.
const X402_MIRROR_RECENT = Number(process.env.X402_MIRROR_RECENT || 3)
// Gen-7 canary (pinned 2026-12-24 on cb01, the LIGHTHOUSE_API_KEY operator
// node; gateway-verified HTTP 200 + byte-exact from two vantages). Re-point at
// the newest epoch's canary if this one ever stops resolving.
const X402_CANARY_CID = process.env.X402_CANARY_CID ||
  'bafkreidm2lgt2yf74gz6ra4l6gixe4xlswproa5k6o6a3k2y7io3jyssby'
const LIGHTHOUSE_GATEWAY_URL = process.env.LIGHTHOUSE_GATEWAY_URL || 'https://gateway.lighthouse.storage'

// The stager pays the PS010 pin fee from its own BCH wallet, then builds the
// claim from the same wallet. A dry wallet means USDC payments still succeed
// but the claim can not be funded, so files silently never get pinned.
//
// NOTE: this is the wallet adapter's address (the "Wallet address:" line in the
// startup log), NOT /ipfs status.bchAddr -- helia-coord reports a different
// address for its own node identity, which typically holds nothing.
const X402_WALLET_ADDRESS = process.env.X402_STAGER_WALLET_ADDRESS ||
  'bitcoincash:qp6yef7tflvg2k2tfek2na00w0wc8xsf3s8mp7cua4'
// Warn below this balance. 40,000 sats ~= 9 pins at the PS010 4,000-sat floor.
const X402_WALLET_MIN_SATS = Number(process.env.X402_WALLET_MIN_SATS || 40000)
// Observed per-pin BCH spend: the PS010 required payment (4,000 sats minimum
// since the 2026-12-24 floor) plus the claim-tx fee (~320 sats at 1 sat/B).
const X402_SATS_PER_PIN_ESTIMATE = Number(process.env.X402_SATS_PER_PIN || 4320)
const FULCRUM_API_BASE = 'https://bch.fullstack.cash/v6/fulcrum'

// Consecutive-failure state, persisted so the daily cron-launched process
// can compare against the previous run.
const X402_STATE_FILE = path.resolve(__dirname, '..', 'private', 'x402-liveness-state.json')

function loadX402State () {
  try {
    return JSON.parse(fs.readFileSync(X402_STATE_FILE, 'utf8'))
  } catch {
    return {}
  }
}

function saveX402State (state) {
  try {
    fs.mkdirSync(path.dirname(X402_STATE_FILE), { recursive: true })
    fs.writeFileSync(X402_STATE_FILE, JSON.stringify(state, null, 2))
  } catch (err) {
    console.log('Error in liveness.js/saveX402State(): ', err)
  }
}

// Shared helper: fetch with timeout + JSON parse. Throws on non-2xx or timeout.
async function x402FetchJson (urlPath, baseUrl = X402_PIN_SERVICE_URL) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), X402_REQUEST_TIMEOUT_MS)
  try {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method: 'GET',
      signal: controller.signal
    })
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${urlPath}`)
    }
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

// Sum the spendable balance at an address via Fulcrum (same route the M12
// pool tooling uses). Returns the UTXO count and the total in sats.
async function fulcrumAddressBalance (address) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), X402_REQUEST_TIMEOUT_MS)
  try {
    const res = await fetch(`${FULCRUM_API_BASE}/utxos/${address}`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: controller.signal
    })
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from fulcrum utxos`)
    }
    const data = await res.json()
    const utxos = Array.isArray(data?.utxos) ? data.utxos : []
    const sats = utxos.reduce((sum, u) => sum + (Number(u?.value) || 0), 0)
    return { utxos: utxos.length, sats }
  } finally {
    clearTimeout(timer)
  }
}

// Shared helper: alarm only when a check fails X402_ALARM_THRESHOLD
// consecutive runs. Returns the message to send, or null if within tolerance.
function x402ConsecutiveFailure (checkName, err) {
  const state = loadX402State()
  const prev = state[checkName]?.consecutiveFailures ?? 0
  const count = prev + 1
  state[checkName] = { consecutiveFailures: count, lastFailTs: new Date().toISOString() }
  saveX402State(state)

  if (count >= X402_ALARM_THRESHOLD) {
    return `${X402_PIN_SERVICE_URL} ${checkName} is DOWN (${count} consecutive runs): ${err.message}`
  }
  return null
}

function x402ResetFailures (checkName) {
  const state = loadX402State()
  if (state[checkName]?.consecutiveFailures) {
    state[checkName] = { consecutiveFailures: 0, lastFailTs: null, lastOkTs: new Date().toISOString() }
    saveX402State(state)
  }
}

class LivenessTests {
  // constructor () {
  //   // this.bchjs = new BCHJS({
  //   //   restURL: config.restURL,
  //   //   apiToken: config.apiToken
  //   // });
  //
  //   // _this = this
  // }

  async runTests () {
    try {
      await utils.log(' ')
      await utils.log('Starting liveness tests...')

      for (let i = 0; i < SERVERS.length; i++) {
        const server = SERVERS[i].serverUrl
        const isTestnet = SERVERS[i].testnet

        const bchjs = new BCHJS({
          restURL: server
        })

        // Full Node
        await this.livenessFullNode(bchjs)

        // Select address for testing indexers.
        let addr = 'bitcoincash:qzt4wy4lkjzwxammh6aq93ucwx023nhkyual03gamw'
        if (isTestnet) { addr = 'bchtest:qqnjfxwqt2a4sfmmlg5xlnp5ywaz3ke3ku9e0kd9fy' }

        // Electrumx / Fulcrum
        await this.livenessElectrumx(bchjs, addr)

        // Select address for testing indexers.
        addr = 'simpleledger:qz9tzs6d5097ejpg279rg0rnlhz546q4fsnck9wh5m'
        if (isTestnet) { addr = 'slptest:qz35h5mfa8w2pqma2jq06lp7dnv5fxkp2shlcycvd5' }

        await this.livenessPsfSlpIndexer(bchjs)

        utils.log(' ')
      }

      await this.livenessFreeBch()

      // x402 pinning service (ipfs-file-stager prod).
      await this.livenessX402Manifest()
      await this.livenessX402IpfsStatus()
      await this.livenessX402Stat()
      await this.livenessX402WalletBalance()

      // Lighthouse mirror health (best-effort by design, silent on failure).
      await this.livenessX402Mirror()
      await this.livenessX402MirrorGateway()

      await utils.log('Liveness tests complete.')
      await utils.log(' ')
    } catch (err) {
      await utils.logAll('Liveness tests FAILED')
      console.log(err)
    }
  }

  // Log lines to the liveness log.
  // Note: The tests in this file mostly use the utils.log() function, not this one.
  log (str) {
    try {
      shell.cd(`${__dirname.toString()}`)
      shell.exec(`echo "${str}" >> ${__dirname.toString()}/../html/logs/liveness.txt`)
      console.log(str)
    } catch (err) {
      console.log('Error in liveness.js/log(): ', err)
    }
  }

  // Test that mainnet full node is up and running.
  async livenessFullNode (bchjs) {
    try {
      await bchjs.Control.getNetworkInfo()

      utils.log(`Full Node connected to ${bchjs.restURL} is OK.`)
    } catch (err) {
      // this.log(`Full Node connected to ${bchjs.restURL} is DOWN.`);
      utils.logAll(`Full Node connected to ${bchjs.restURL} is DOWN`)

      console.log('Error in liveness.js/livenessFullNode(): ', err)
    }
  }

  // Test that mainnet Electrumx API is up and running.
  async livenessElectrumx (bchjs, addr) {
    try {
      await bchjs.Electrumx.balance(addr)

      utils.log(`Fulcrum server connected to ${bchjs.restURL} is OK.`)
    } catch (err) {
      // this.log(`Fulcrum server connected to ${bchjs.restURL} is DOWN.`);
      utils.logAll(`Fulcrum server connected to ${bchjs.restURL}is DOWN`)
      console.error('Error in liveness.js/livenessElectrumx(): ', err)
    }
  }

  // Test that mainnet Electrumx API is up and running.
  async livenessSlpdb (bchjs, addr) {
    try {
      await bchjs.SLP.Utils.balancesForAddress(addr)
      // console.log(`details: ${JSON.stringify(details,null,2)}`)

      utils.log(`SLPDB server connected to ${bchjs.restURL} is OK.`)
    } catch (err) {
      utils.logAll(`SLPDB server connected to ${bchjs.restURL}is DOWN`)

      console.error('Error in liveness.js/livenessSlpdb(): ', err)
    }
  }

  // Test that the psf-slp-indexer is responsive.
  async livenessPsfSlpIndexer (bchjs) {
    try {
      await bchjs.PsfSlpIndexer.status()
      // console.log(`details: ${JSON.stringify(details,null,2)}`)

      utils.log(`psf-slp-indexer server connected to ${bchjs.restURL} is OK.`)
    } catch (err) {
      utils.logAll(`psf-slp-indexer server connected to ${bchjs.restURL}is DOWN`)

      console.error('Error in liveness.js/livenessPsfSlpIndexer(): ', err)
    }
  }

  async slpdbHealth (bchjs) {
    try {
      const blockHeight = await bchjs.Blockchain.getBlockCount()
      // console.log(`blockHeight: ${JSON.stringify(blockHeight, null, 2)}`);

      const slpdbStatus = await bchjs.SLP.Utils.getStatus()
      // console.log(`slpdbStatus: ${JSON.stringify(slpdbStatus, null, 2)}`);

      const slpdbBchBlockHeight = slpdbStatus.bchBlockHeight
      const slpdbProcessedBlockHeight = slpdbStatus.slpProcessedBlockHeight

      if (slpdbBchBlockHeight !== blockHeight) {
        utils.logAll(
          `Warning: SLPDB may have fallen behind. Current block height: ${blockHeight}, SLPDB block height: ${slpdbBchBlockHeight}`
        )
        return
      }

      if (
        slpdbProcessedBlockHeight !== null &&
        slpdbProcessedBlockHeight !== blockHeight
      ) {
        utils.logAll(
          `Warning: SLPDB may have fallen behind. Current block height: ${blockHeight}, SLPDB *processed* block height: ${slpdbProcessedBlockHeight}`
        )
        return
      }

      utils.log(
        `SLPDB connected to ${bchjs.restURL} is synced to the current block height of ${blockHeight}`
      )
    } catch (err) {
      console.error('Error in liveness.js/slpdbHealth(): ', err)
    }
  }

  // Test that mainnet Blockbook API is up and running.
  async livenessBlockbook (bchjs, addr) {
    try {
      await this.bchjs.Blockbook.balance(
        'bitcoincash:qzt4wy4lkjzwxammh6aq93ucwx023nhkyual03gamw'
      )
      // console.log(`details: ${JSON.stringify(details,null,2)}`)
      this.log('Mainnet Blockbook API is OK.')
    } catch (err) {
      this.log('Mainnet Blockbook API is DOWN.')
      utils.logAll('Mainnet Blockbook API is DOWN')
      console.log('Error in liveness.js/mainnetBlockbook(): ', err)
    }
  }

  async livenessFreeBch () {
    try {
      const slpWallet = new SlpWallet(undefined, { interface: 'consumer-api' })
      await slpWallet.walletInfoPromise

      const addr = 'bitcoincash:qrl2nlsaayk6ekxn80pq0ks32dya8xfclyktem2mqj'

      await slpWallet.getBalance(addr)
      // console.log("result: ", result);

      utils.log('free-bch.fullstack.cash is OK.')
    } catch (err) {
      utils.logAll(`Error in livenessFreeBch(): ${err.message}`)
      console.log(err)
    }
  }

  // Mirror health, probe A: the most recent claims must not carry
  // lighthouseStatus 'error' -- that means the claim landed on-chain (the
  // customer paid) but the file was never mirrored, and the public gateway
  // will 403 it. The service records the failure silently, so this is the
  // operator alert. Immediate alarm per CID (no flaky-network class to
  // de-bounce), deduped in the state file until the pin heals (re-pin or the
  // mirror retry queue).
  async livenessX402Mirror () {
    try {
      const list = await x402FetchJson('/ipfs/pins/1', X402_FREE_BCH_URL)
      const recent = (list?.pins?.pins || []).slice(0, X402_MIRROR_RECENT)

      const state = loadX402State()
      const alerted = state.mirrorAlertedCids || {}

      const bad = []
      for (const pin of recent) {
        const cid = pin?.cid
        if (!cid || typeof cid !== 'string') continue
        try {
          const st = await x402FetchJson(`/ipfs/pin-status/${cid}`, X402_FREE_BCH_URL)
          if (st?.lighthouseStatus === 'error') bad.push(cid)
        } catch (err) {
          // A missing/failed pin-status row is not a mirror alarm.
          console.log(`livenessX402Mirror: pin-status probe skipped for ${cid}: ${err.message}`)
        }
      }

      // Forget alerts for pins that healed, so a new failure re-alarms.
      for (const cid of Object.keys(alerted)) {
        if (!bad.includes(cid)) delete alerted[cid]
      }

      const fresh = bad.filter(cid => !alerted[cid])
      if (fresh.length) {
        for (const cid of fresh) alerted[cid] = new Date().toISOString()
        state.mirrorAlertedCids = alerted
        saveX402State(state)
        utils.logAll(
          `x402 pin mirror FAILED for ${fresh.length} recent claim(s): ${fresh.join(', ')}. ` +
          'Claims are on-chain but the files were not mirrored to Lighthouse (lighthouseStatus: error); ' +
          'the gateway will 403 them. Needs a re-pin or the mirror retry queue.'
        )
        return
      }

      state.mirrorAlertedCids = alerted
      saveX402State(state)
      if (bad.length) {
        utils.log(`x402 pin mirror still FAILED for known claim(s) (already alerted): ${bad.join(', ')}.`)
      } else {
        x402ResetFailures('livenessX402Mirror')
        utils.log(`x402 pin mirror health OK for the ${recent.length} most recent claim(s).`)
      }
    } catch (err) {
      console.log('Error in liveness.js/livenessX402Mirror(): ', err)
      const msg = x402ConsecutiveFailure('livenessX402Mirror', err)
      if (msg) utils.logAll(msg)
      else utils.log(`x402 pin mirror check failed once (tolerated): ${err.message}`)
    }
  }

  // Mirror health, probe B: the epoch canary stays pinned on a
  // Lighthouse-keyed operator node. If the public gateway stops resolving it,
  // the mirror pipeline is broken network-wide (key removed, Lighthouse
  // outage). Debounced like the other endpoint checks so a single CDN hiccup
  // is tolerated.
  async livenessX402MirrorGateway () {
    try {
      const url = `${LIGHTHOUSE_GATEWAY_URL}/ipfs/${X402_CANARY_CID}`
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), X402_REQUEST_TIMEOUT_MS)
      let status
      try {
        const res = await fetch(url, { method: 'GET', signal: controller.signal })
        status = res.status
        try { await res.arrayBuffer() } catch { } // drain, don't keep the body
      } finally {
        clearTimeout(timer)
      }
      if (status !== 200) {
        throw new Error(`gateway returned HTTP ${status} for canary ${X402_CANARY_CID}`)
      }
      x402ResetFailures('livenessX402MirrorGateway')
      utils.log('x402 pin mirror gateway resolves the canary (HTTP 200).')
    } catch (err) {
      console.log('Error in liveness.js/livenessX402MirrorGateway(): ', err)
      const msg = x402ConsecutiveFailure('livenessX402MirrorGateway', err)
      if (msg) utils.logAll(msg)
      else utils.log(`x402 pin mirror gateway check failed once (tolerated): ${err.message}`)
    }
  }

  // Test that the x402 pinning service answers with a valid payment manifest.
  async livenessX402Manifest () {
    try {
      const data = await x402FetchJson('/.well-known/x402')

      if (data?.x402Version !== 2) {
        throw new Error(`unexpected x402Version: ${data?.x402Version}`)
      }
      if (data?.network !== 'eip155:8453') {
        throw new Error(`unexpected network: ${data?.network}`)
      }

      x402ResetFailures('livenessX402Manifest')
      utils.log('x402 pinning service manifest (file-hosting.cashstack.nl) is OK.')
    } catch (err) {
      console.log('Error in liveness.js/livenessX402Manifest(): ', err)
      const msg = x402ConsecutiveFailure('livenessX402Manifest', err)
      if (msg) utils.logAll(msg)
      else utils.log(`x402 pinning service manifest (file-hosting.cashstack.nl) failed once (tolerated): ${err.message}`)
    }
  }

  // Test that the x402 pinning service has helia initialized (not just Koa listening).
  async livenessX402IpfsStatus () {
    try {
      const data = await x402FetchJson('/ipfs')

      const ipfsId = data?.status?.ipfsId
      if (typeof ipfsId !== 'string' || !ipfsId.startsWith('12D3KooW')) {
        throw new Error(`unexpected or missing status.ipfsId: ${ipfsId}`)
      }

      x402ResetFailures('livenessX402IpfsStatus')
      utils.log('x402 pinning service IPFS node (file-hosting.cashstack.nl) is OK.')
    } catch (err) {
      console.log('Error in liveness.js/livenessX402IpfsStatus(): ', err)
      const msg = x402ConsecutiveFailure('livenessX402IpfsStatus', err)
      if (msg) utils.logAll(msg)
      else utils.log(`x402 pinning service IPFS node (file-hosting.cashstack.nl) failed once (tolerated): ${err.message}`)
    }
  }

  // Test the full read path of the x402 pinning service (tunnel -> nginx -> app -> mongo -> IPFS).
  async livenessX402Stat () {
    try {
      const data = await x402FetchJson(`/ipfs/stat/${X402_KNOWN_STAT_CID}`)

      if (data?.cid !== X402_KNOWN_STAT_CID || data?.fileSize !== X402_KNOWN_STAT_SIZE) {
        throw new Error(`unexpected stat result: cid=${data?.cid}, fileSize=${data?.fileSize}`)
      }

      x402ResetFailures('livenessX402Stat')
      utils.log('x402 pinning service stat endpoint (file-hosting.cashstack.nl) is OK.')
    } catch (err) {
      console.log('Error in liveness.js/livenessX402Stat(): ', err)
      const msg = x402ConsecutiveFailure('livenessX402Stat', err)
      if (msg) utils.logAll(msg)
      else utils.log(`x402 pinning service stat endpoint (file-hosting.cashstack.nl) failed once (tolerated): ${err.message}`)
    }
  }

  // Test that the x402 pinning service's BCH wallet (which funds every PS010 pin
  // payment and the claim that follows) has enough balance left.
  //
  // This is an immediate alarm, not a consecutive-failure one: when the wallet
  // is dry, USDC payments keep succeeding while claims fail, so files are
  // accepted and never pinned. There is no flaky-network class of false
  // positive to de-bounce here, and one page per daily run is the right cadence.
  async livenessX402WalletBalance () {
    try {
      const { utxos, sats } = await fulcrumAddressBalance(X402_WALLET_ADDRESS)
      const pinsLeft = Math.floor(sats / X402_SATS_PER_PIN_ESTIMATE)
      const detail = `${sats} sats in ${utxos} UTXO(s), ~${pinsLeft} pin(s) left at ~${X402_SATS_PER_PIN_ESTIMATE} sats/pin`

      if (sats < X402_WALLET_MIN_SATS) {
        x402ResetFailures('livenessX402WalletBalance')
        utils.logAll(
          `x402 pinning service BCH wallet is LOW: ${detail} (${X402_WALLET_ADDRESS}). ` +
          `Threshold ${X402_WALLET_MIN_SATS} sats. Top it up or claims will start failing even though USDC payments succeed.`
        )
        return
      }

      x402ResetFailures('livenessX402WalletBalance')
      utils.log(`x402 pinning service BCH wallet balance is OK (${detail}).`)
    } catch (err) {
      console.log('Error in liveness.js/livenessX402WalletBalance(): ', err)
      const msg = x402ConsecutiveFailure('livenessX402WalletBalance', err)
      if (msg) utils.logAll(msg)
      else utils.log(`x402 pinning service BCH wallet balance failed once (tolerated): ${err.message}`)
    }
  }
}

export default LivenessTests
