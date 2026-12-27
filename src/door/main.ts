#!/usr/bin/env node
import { readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { BatchSettlementChannelManager } from '@x402/evm/batch-settlement/server';
import { createPublicClient, http, isAddress } from 'viem';
import { base } from 'viem/chains';
import { idleMsFor, startClaims, x402Command } from '../x402/claims.js';
import { createFacilitatorConfig } from '@coinbase/x402';
import type { ReceiptSigner } from './receipts.js';
import { privateKeyToAccount } from 'viem/accounts';
import type { HostApi } from '../tenant/host-api.js';
import type { Offer } from '../types.js';
import { CAPITAL_FILE, CapitalBook, capitalAtRisk } from './capital.js';
import { baseChannelChain } from './channel-chain.js';
import { OPTIN_CODES_FILE, OptinCodes, optinKey, parseXHandle } from './optin-codes.js';
import { checkReferralFund, doorFunding, referralConfig, parseSweepKeep, parseCdpKey, parsePayerKey, parseTrustProxy, rattlePageOn } from './config.js';
import { fetchHostOffer, listedOffers } from './host-offers.js';
import { DEPOSIT_TICK_TIMEOUT_MS, doorPayer, httpHostApi, type DoorPayer, type ReadContract } from './host-http.js';
import { HostQueue } from './host-queue.js';
import { CAPITAL, CORE_DIFFERS_FILE, CORE_SHADOW_FILE, CORE_STATE_FILE, coreMode, CoreShadow, DEPOSIT, FLOOR, RANGES, REFERRAL, SWEEP, TIMEOUT } from './core-shadow.js';
import { requireRules } from '../core/client.js';
import { modeOf } from '../core/rules.js';
import { capitalAllocator, hostFundingWaiting, HOSTS_FILE, HostRegistry, leasesTicking, startChannelReaper } from './hosts.js';
import { DoorLedger, LEDGER_FILE, offerOfSnapshot } from './ledger.js';
import { lateSettle } from './late-settle.js';
import { guardedPass } from './pass-guard.js';
import { startProbes } from './probe.js';
import { campaignFile, campaignSink } from './campaign.js';
import { fileRequestSink } from './reqlog.js';
import { blockAddresses, safeFetch } from './safe-fetch.js';
import { errorReason } from './redact.js';
import { doorApp } from './server.js';
import { AllowanceStore } from './allowances.js';
import { bountyCheckCommand, liveCheckDeps } from './bounty-check.js';
import { parseRecurringStarts } from './recurring.js';
import { BOUNTY_CLAIMS_FILE, BountyStore, bountiesCommand } from './bounties.js';
import { GrantStore, readFundPublic } from './grants.js';
import { BASE_USDC, buildSchemes, facilitatorOffersBatch, facilitatorSupportedKinds, parseClaimKey, usdcArrival, type Schemes, type X402Config } from '../x402/seller.js';
import { baseUsdcWallet, startSweep } from './sweep.js';
import { unblockCommand } from './unblock.js';
import { enforceWeb, WEB_BLOCKS_FILE, WebBlocks, webCommand, type WebState } from './web-blocks.js';
import { hostsCommand } from './hosts-command.js';
import { REFERRALS_FILE, ReferralStore } from './referrals.js';
import { applyReferralOps, baseReferralSend, guardedPayouts, holdOpenIntents, PAYOUTS_FILE, PayoutLog, payoutOnce, REFERRAL_OPS_FILE, waitWhile } from './referral-payouts.js';
import { referralsCommand } from './referrals-command.js';
import { checkResidents, doorFetchCard, residentsCommand, RESIDENTS_FILE, ResidentStore } from './residents.js';

const REQUEST_LOG_FILE = 'requests.jsonl';
/** Visits to the link in Moltbook text, and what those visitors did the same day (campaign.ts). */
const CAMPAIGN_FILE = 'moltbook.jsonl';
/** The body a host may answer the door with: an output part (48 KiB as base64) and its JSON wrapper fit. */
const HOST_MAX_BYTES = 128 * 1024;

function need(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new Error(`${name} is required`);
  return v;
}

/** The door's Base key (CHARTER_DOOR_PAYER_KEY_FILE), which pays hosts and is the renters' payTo. Readable by its owner only. */
/** Receipts are signed by the door's payer key: its address is already public as `payer` in /v1/door. */
function receiptSigner(key: `0x${string}`): ReceiptSigner {
  const account = privateKeyToAccount(key);
  return { address: account.address, signMessage: ({ message }) => account.signMessage({ message }) };
}

function payerKey(env: NodeJS.ProcessEnv): `0x${string}` {
  const file = need(env, 'CHARTER_DOOR_PAYER_KEY_FILE');
  if ((statSync(file).mode & 0o077) !== 0) throw new Error(`CHARTER_DOOR_PAYER_KEY_FILE ${file} must be readable by its owner only (chmod 0400)`);
  return parsePayerKey(readFileSync(file, 'utf8'));
}

/** The renter-facing x402 config: where payments go, which facilitator, the claim key, the channel records. */
function x402Config(env: NodeJS.ProcessEnv, payTo: `0x${string}`): X402Config {
  return {
    payTo,
    network: 'eip155:8453',
    facilitatorUrl: env.X402_FACILITATOR_URL?.trim() || 'https://facilitator.payai.network',
    claimKey: parseClaimKey(readFileSync(need(env, 'CHARTER_CLAIM_KEY_FILE'), 'utf8')),
    channelDir: join(need(env, 'CHARTER_DATA_DIR'), 'x402-channels'),
    // Never verify a voucher against mirrored state alone: the facilitator's answer is what tells the
    // door a payer asked to withdraw, and the door pays the host before it claims. 0 forces that sync
    // on every voucher (seller.ts says what the field does).
    onchainStateTtlMs: 0,
    ...cdpExact(env),
  };
}

/** CDP as the exact facilitator, when CHARTER_CDP_KEY_FILE names a key: what lists the door in CDP's Bazaar. */
function cdpExact(env: NodeJS.ProcessEnv): Pick<X402Config, 'exactFacilitator'> {
  const file = env.CHARTER_CDP_KEY_FILE?.trim();
  if (!file) return {};
  const key = parseCdpKey(readFileSync(file, 'utf8'));
  return { exactFacilitator: createFacilitatorConfig(key.id, key.secret) };
}

function claimManager(cfg: X402Config, schemes: Schemes): BatchSettlementChannelManager {
  return new BatchSettlementChannelManager({ scheme: schemes.batch, facilitator: schemes.facilitator, receiver: cfg.payTo as `0x${string}`, token: BASE_USDC, network: cfg.network });
}

/** BASE_RPC_URL, default the public Base endpoint. */
const baseRpcUrl = (env: NodeJS.ProcessEnv): string => env.BASE_RPC_URL?.trim() || 'https://mainnet.base.org';

/** Base reads for the door's host channels. */
function baseReader(env: NodeJS.ProcessEnv): ReadContract {
  const client = createPublicClient({ chain: base, transport: http(baseRpcUrl(env)) });
  return (args) => client.readContract(args as Parameters<typeof client.readContract>[0]);
}

/**
 * fetch for every call to a host, free or paid: safeFetch, with room for an output part. Its time limit is the
 * longest a call may run (a tick carrying a deposit); httpHostApi holds every other call to HOST_TIMEOUT_MS.
 */
const hostFetch: typeof fetch = (input, init) => safeFetch(input as string | URL | Request, { ...init, maxBytes: HOST_MAX_BYTES, timeoutMs: DEPOSIT_TICK_TIMEOUT_MS });

/**
 * One HostApi per host and payment terms (url, payTo, tick price), kept for the door's life: what a tick
 * paid is remembered across calls, so a spent index is never sent again. A lease snapshots its offer, so all
 * of one lease's calls reach one instance; every instance shares the door's payer and one queue.
 */
function hostApis(payer: DoorPayer): (o: Offer) => HostApi {
  const queue = new HostQueue();
  const apis = new Map<string, HostApi>();
  return (o) => {
    // A lease from before the cut-over names no HTTPS host: there is nothing to call.
    if (!o.url || !o.hostId || !o.payTo) throw new Error('host_unreachable');
    const key = `${o.hostId} ${o.url} ${o.payTo.toLowerCase()} ${o.tickPrice}`;
    let api = apis.get(key);
    if (!api) apis.set(key, (api = httpHostApi(o, { payer, queue, fetch: hostFetch })));
    return api;
  };
}

async function main(): Promise<void> {
  const env = process.env;
  const port = Number(need(env, 'CHARTER_DOOR_PORT'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('CHARTER_DOOR_PORT must be a port number');
  const dataDir = need(env, 'CHARTER_DATA_DIR');
  const ledger = new DoorLedger(join(dataDir, LEDGER_FILE));
  const trustProxy = parseTrustProxy(env.CHARTER_DOOR_TRUST_PROXY);
  const funding = doorFunding(env);
  blockAddresses(funding.selfAddrs);

  const grants = new GrantStore(join(dataDir, 'grants.jsonl'), Date.now);
  // Bounties are off until CHARTER_BOUNTIES_OPEN_AT names when they open (an ISO time): no routes, no page data.
  const bountiesRaw = env.CHARTER_BOUNTIES_OPEN_AT?.trim();
  const bountiesOpenAt = bountiesRaw ? Date.parse(bountiesRaw) : undefined;
  if (bountiesOpenAt !== undefined && !Number.isFinite(bountiesOpenAt)) throw new Error(`CHARTER_BOUNTIES_OPEN_AT must be an ISO time: ${JSON.stringify(bountiesRaw)}`);
  // Recurring bounties are each off until CHARTER_RECURRING_BOUNTIES names them with a start: <id>@<ISO time>, comma separated.
  const recurringStarts = parseRecurringStarts(env.CHARTER_RECURRING_BOUNTIES);
  if (recurringStarts.size > 0 && bountiesOpenAt === undefined) throw new Error('CHARTER_RECURRING_BOUNTIES needs CHARTER_BOUNTIES_OPEN_AT: the bounty routes are off without it');
  const webBlocks = new WebBlocks(join(dataDir, WEB_BLOCKS_FILE));
  // No full web address: blocked, or on a grant whose grantee has paid no hour. Such a home runs no public service, so it is not listed.
  const webOff = (homeId: string): boolean => webBlocks.blocked(homeId) || grants.grantWeb(homeId) === 'static';
  const residentStore = new ResidentStore(join(dataDir, RESIDENTS_FILE));
  const firstParty = new Set(
    (env.CHARTER_FIRST_PARTY_PAYERS ?? '').split(',').map((a) => a.trim().toLowerCase()).filter((a) => a !== ''),
  );
  for (const a of firstParty) {
    if (!/^0x[0-9a-f]{40}$/.test(a)) throw new Error(`CHARTER_FIRST_PARTY_PAYERS must be comma separated 0x addresses (40 hex characters): ${JSON.stringify(a)}`);
  }
  const fetchCard = doorFetchCard();
  grants.dropOldPitches();
  setInterval(() => grants.dropOldPitches(), 3_600_000).unref();
  // Intake is open only while the fund says so and its last report is under 10 minutes old; a fund that
  // has not reported (no file) or has stopped reporting means closed.
  const fundOpen = (): boolean => readFundPublic(join(dataDir, 'fund-public.json'), Date.now())?.open === true;

  const fundTokenFile = env.CHARTER_FUND_TOKEN_FILE?.trim();
  const fundToken = fundTokenFile ? readFileSync(fundTokenFile, 'utf8').trim() : undefined;
  if (fundTokenFile && !fundToken) throw new Error(`CHARTER_FUND_TOKEN_FILE ${fundTokenFile} is empty`);
  const fundAddressRaw = env.CHARTER_FUND_ADDRESS?.trim();
  if (fundAddressRaw && !/^0x[0-9a-fA-F]{40}$/.test(fundAddressRaw)) throw new Error('CHARTER_FUND_ADDRESS must be a 0x address (40 hex characters)');

  // Referrals: the store and the payout log always exist, so a rate set back to 0 still answers and holds what is owed.
  const referralCfg = referralConfig(env);
  checkReferralFund(referralCfg, fundToken !== undefined, fundAddressRaw);
  const referralStore = new ReferralStore(join(dataDir, REFERRALS_FILE));
  const payoutLog = new PayoutLog(join(dataDir, PAYOUTS_FILE));
  const referralOps = { store: referralStore, log: payoutLog, opsFile: join(dataDir, REFERRAL_OPS_FILE), now: Date.now };
  const referralAlert = async (m: string) => console.error(`charter-door ${m}`);
  // An operator's resolve written while the door was down closes its intent before open intents are held.
  // A referral file problem must not keep the door from serving renters: it is logged, and holding still runs.
  const applyOpsLogged = (): void => {
    try {
      applyReferralOps(referralOps);
    } catch (e) {
      console.error(`charter-door referral ops not applied: ${errorReason(e)}`);
    }
  };
  applyOpsLogged();
  await holdOpenIntents({ store: referralStore, log: payoutLog, alert: referralAlert });
  console.log(referralCfg.bps > 0
    ? `charter-door: referrals pay ${referralCfg.bps} bps, ${referralCfg.hosts.size} listed hosts`
    : `charter-door: referrals off (CHARTER_REFERRAL_BPS 0), ${referralCfg.hosts.size} listed hosts`);

  const allowTokenFile = env.CHARTER_ALLOW_TOKEN_FILE?.trim();
  const allowToken = allowTokenFile ? readFileSync(allowTokenFile, 'utf8').trim() : undefined;
  if (allowTokenFile && !allowToken) throw new Error(`CHARTER_ALLOW_TOKEN_FILE ${allowTokenFile} is empty`);
  const allowAddressRaw = env.CHARTER_ALLOW_ADDRESS?.trim();
  if (allowAddressRaw && !/^0x[0-9a-fA-F]{40}$/.test(allowAddressRaw)) throw new Error('CHARTER_ALLOW_ADDRESS must be a 0x address (40 hex characters)');
  const allowances = new AllowanceStore(join(dataDir, 'allowances.jsonl'), Date.now);

  // Hosts: who registered, what the door has locked in their channels, and how much more it may lock.
  const registry = new HostRegistry(join(dataDir, HOSTS_FILE));
  const capital = new CapitalBook(join(dataDir, CAPITAL_FILE));
  // What the caps count: deposits not withdrawn and not yet charged by the host (R10), plus a deposit
  // chosen but not yet signed (reservedNow), so two hosts' deposits signed at once cannot each pass a
  // tier cap only one fits. `parts` carries the reservation in `deposited`, so kind 11's totals are the
  // same numbers the allocator weighs; floored at what was charged, so atRisk(parts) is locked itself.
  // `payer` is built below; this runs later.
  const atRisk = capitalAtRisk(capital, (hostId) => payer.chargedNow(hostId));
  const locked = Object.assign(
    (hostId: string): bigint => atRisk(hostId) + payer.reservedNow(hostId),
    {
      parts: (hostId: string) => {
        const part = atRisk.parts!(hostId); // capitalAtRisk always gives parts
        const reserved = payer.reservedNow(hostId);
        return { deposited: (part.deposited > part.charged ? part.deposited : part.charged) + reserved, charged: part.charged };
      },
    },
  );
  const largeHosts = new Set(funding.largeHosts);
  const depositFor = capitalAllocator({
    largeHosts,
    registry, locked, probeDeposit: funding.probeDeposit, hostDeposit: funding.hostDeposit, probeCap: funding.probeCap, hostCap: funding.hostCap,
  });
  const key = payerKey(env);
  // Unset: no opt-in code is served (the X account is not up, or Drew turned naming off).
  const socialHandle = parseXHandle(env.CHARTER_SOCIAL_X_HANDLE, 'CHARTER_SOCIAL_X_HANDLE');
  // charter-core is asked what the door may sign: in shadow its answer is only written down, on, nothing is signed without its yes (docs/ops.md).
  const mode = coreMode(env.CHARTER_CORE);
  // And, by CHARTER_CORE_RANGES, whether a tick keeps one price across attempts: the same program, asked kind 2.
  const rangesMode = modeOf(RANGES, env);
  // By CHARTER_CORE_DEPOSIT, how much the door deposits into a host's channel: kind 3.
  const depositMode = modeOf(DEPOSIT, env);
  // By CHARTER_CORE_TIMEOUT, whether a deposit lost to a timeout is the door's own wait, inside the day's cap: kind 4.
  const timeoutMode = modeOf(TIMEOUT, env);
  // By CHARTER_CORE_REFERRAL, what one referral payout may send: kind 8.
  const referralMode = modeOf(REFERRAL, env);
  // By CHARTER_CORE_SWEEP, the daily sweep to the operator's address: kind 9.
  const sweepMode = modeOf(SWEEP, env);
  // By CHARTER_CORE_CAPITAL, the two totals that a deposit is weighed by: kind 11.
  const capitalMode = modeOf(CAPITAL, env);
  // By CHARTER_CORE_FLOOR, the paid time a payer is shown: kind 13.
  const floorMode = modeOf(FLOOR, env);
  const modes = [mode, rangesMode, depositMode, timeoutMode, referralMode, sweepMode, capitalMode, floorMode];
  const coreState = join(dataDir, CORE_STATE_FILE);
  // The ops check watches this file, so it is there only while charter-core is in charge.
  if (!modes.includes('on')) rmSync(coreState, { force: true });
  const core = modes.every((m) => m === 'off') ? undefined
    : new CoreShadow({ file: join(dataDir, CORE_SHADOW_FILE), inCharge: mode === 'on', tick: mode, ranges: rangesMode, deposit: depositMode, timeout: timeoutMode, referral: referralMode, sweep: sweepMode, capital: capitalMode, floor: floorMode, stateFile: coreState, differsFile: join(dataDir, CORE_DIFFERS_FILE) });
  // A setting that is `on` ahead of the installed program stops the door here, before anything is paid; one in shadow is
  // alerted on and the door goes on. Kind 1 is not checked so: every program has it.
  if (core) await requireRules(core, env, [RANGES, DEPOSIT, TIMEOUT, REFERRAL, SWEEP, CAPITAL, FLOOR]).catch(async (e: unknown) => (await core.stop(), Promise.reject(e)));
  const payer = doorPayer({
    key,
    ...(core && mode !== 'off' ? { core } : {}),
    ...(core?.ranges ? { ranges: core.ranges } : {}),
    ...(core?.deposits ? { deposits: core.deposits } : {}),
    ...(core?.risks ? { risks: core.risks } : {}),
    channelDir: env.CHARTER_HOST_CHANNEL_DIR?.trim() || join(dataDir, 'host-channels'),
    depositFor,
    atRisk: locked,
    fetch: hostFetch,
    onDeposit: (hostId, channelId, amount) => {
      capital.deposited(hostId, amount);
      ledger.depositSigned(hostId);
      console.log(`charter-door: deposit ${amount} micro-USDC signed into channel ${channelId} of host ${hostId}`);
    },
    onDepositLapsed: (hostId, channelId, amount) => {
      capital.withdrawn(hostId, amount);
      ledger.depositLapsed(hostId, Date.now());
      console.log(`charter-door: deposit ${amount} micro-USDC into channel ${channelId} of host ${hostId} lapsed unlanded; released`);
    },
    readContract: baseReader(env),
  });
  // A deposit or settle whose answer was lost before a restart: the chain says what landed.
  try {
    await payer.resyncAll();
  } catch (e) {
    console.error(`charter-door: host channels not resynced from chain at boot: ${errorReason(e)}`);
  }
  const apiOf = hostApis(payer);
  const fetchOffer = (url: string) => fetchHostOffer(url, (input, init) => safeFetch(input as string | URL | Request, init ?? {}));

  const x402 = x402Config(env, payer.address);
  const schemes = buildSchemes(x402);
  const claims = claimManager(x402, schemes);
  // Batch is offered only when the facilitator lists it: otherwise every tick, exact included, would fail.
  const offerBatch = await facilitatorOffersBatch(x402.facilitatorUrl, x402.network);
  if (!offerBatch) console.error(`charter-door: ${x402.facilitatorUrl} does not list batch-settlement on ${x402.network}; ticks are exact only until a restart`);
  if (x402.exactFacilitator) {
    // Said at boot because the resource server falls back to the main facilitator without a word.
    try {
      const kinds = await facilitatorSupportedKinds(x402.exactFacilitator);
      const ok = kinds.some((k) => k.scheme === 'exact' && k.network === x402.network);
      if (ok) console.log(`charter-door: exact settles through ${x402.exactFacilitator.url}`);
      else console.error(`charter-door: ${x402.exactFacilitator.url} does not list exact on ${x402.network}; exact settles through ${x402.facilitatorUrl}`);
    } catch (e) {
      console.error(`charter-door: ${x402.exactFacilitator.url} unreachable or refused the key (${String(e instanceof Error ? e.message : e).slice(0, 160)}); exact settles through ${x402.facilitatorUrl} until a restart`);
    }
  }

  const fundingWaiting = hostFundingWaiting({ registry, locked, depositFor });
  const app = doorApp({
    rattlePage: rattlePageOn(env),
    offers: listedOffers({ registry, fetchOffer, now: Date.now }),
    api: apiOf,
    payer: payer.address,
    receiptSigner: receiptSigner(key),
    registry,
    fee: funding.doorFee,
    largeHosts,
    hostDailyLoss: funding.hostDailyLoss,
    depositTimeoutDailyCap: funding.depositTimeoutDailyCap,
    ...(core?.timeouts ? { timeouts: core.timeouts } : {}),
    ...(core?.floors ? { floors: core.floors } : {}),
    fundingWaiting,
    ledger,
    dataDir,
    grants,
    webOff,
    webStatic: (homeId) => !webBlocks.blocked(homeId) && grants.grantWeb(homeId) === 'static',
    residents: { store: residentStore, fetchCard, firstParty, alert: (m) => console.error(`charter-door ${m}`) },
    ...(bountiesOpenAt !== undefined ? { bounties: { store: new BountyStore(join(dataDir, BOUNTY_CLAIMS_FILE), Date.now), opensAt: bountiesOpenAt, firstParty, recurring: recurringStarts } } : {}),
    fundOpen,
    ...(fundToken ? { fundToken } : {}),
    ...(fundAddressRaw ? { fundAddress: fundAddressRaw.toLowerCase() } : {}),
    allowances,
    referrals: { store: referralStore, bps: referralCfg.bps, hosts: referralCfg.hosts, log: payoutLog },
    ...(allowToken ? { allowToken } : {}),
    ...(allowAddressRaw ? { allowAddress: allowAddressRaw.toLowerCase() } : {}),
    ...(env.CHARTER_ALLOW_PAGE_URL?.trim() ? { allowPageUrl: env.CHARTER_ALLOW_PAGE_URL.trim() } : {}),
    ...(socialHandle ? { social: { handle: socialHandle, codes: new OptinCodes(join(dataDir, OPTIN_CODES_FILE), optinKey(key)) } } : {}),
    ...(env.CHARTER_DOOR_SLEEP?.trim() === '1' ? { sleep: true } : {}),
    x402,
    schemes,
    offerBatch,
    lateSettle: lateSettle({
      arrived: usdcArrival(createPublicClient({ chain: base, transport: http(baseRpcUrl(env)) }), x402.payTo),
      now: Date.now,
      // A question still open does not keep a stopping door alive.
      wait: (ms) => new Promise((r) => void setTimeout(r, ms).unref()),
    }),
    ...(trustProxy === undefined ? {} : { trustProxy }),
    ...(env.CHARTER_CONTACT_EMAIL?.trim() ? { contactEmail: env.CHARTER_CONTACT_EMAIL.trim() } : {}),
    ...(env.CHARTER_REQUEST_LOG?.trim() === 'off' ? {} : { requestSink: campaignSink(fileRequestSink(join(dataDir, REQUEST_LOG_FILE)), campaignFile(join(dataDir, CAMPAIGN_FILE))) }),
  });
  const host = env.CHARTER_DOOR_HOST?.trim() || '127.0.0.1';
  const server = app.listen(port, host);
  console.log(`charter-door listening on ${host}:${port}, paying hosts as ${payer.address}`);
  // The refund idle window follows the longest interval of any lease this door has opened (two hours on an hourly offer).
  startClaims(claims, { log: (m) => console.log(m), idleMs: () => idleMsFor(ledger.all().map((l) => l.offer.intervalSeconds)) });
  const stopProbes = startProbes({
    registry, apiOf, fetchOffer, depositFor, locked, probeMaxTick: funding.probeMaxTick, largeHosts, perDay: funding.probesPerDay,
    now: Date.now, log: (m) => console.log(`charter-door: ${m}`),
  });
  // A host's channel goes quiet once neither a renter's lease nor a probe has paid through it.
  const lastLeaseAt = (hostId: string): number | undefined => {
    let last = registry.get(hostId)?.probes.lastAt;
    for (const l of ledger.all()) {
      if (l.offer.hostId !== hostId) continue;
      const at = Math.max(l.createdAt, l.lastTickAt ?? 0);
      if (last === undefined || at > last) last = at;
    }
    return last;
  };
  // A renter still paying a dropped host: its channel is left until that lease stops ticking.
  const ticking = (hostId: string): boolean => leasesTicking(ledger.all(), hostId, Date.now());
  const stopReaper = startChannelReaper({
    registry, payer, chain: baseChannelChain(baseRpcUrl(env), key), lastLeaseAt, ticking,
    // Releasing what is at risk leaves the book equal to what the host charged: nothing counted once channels are empty.
    // `atRisk`, not `locked`: a deposit merely reserved is not in the book, so it is not the reaper's to release.
    capital: { locked: atRisk, withdrawn: (hostId, amount) => capital.withdrawn(hostId, amount) },
    now: Date.now, log: (m) => console.log(`charter-door: ${m}`),
  });
  // Daily: everything the wallet holds above CHARTER_SWEEP_KEEP goes to CHARTER_SWEEP_TO. A failure is logged
  // at error level with a stable prefix the ops check greps for.
  const sweepTo = need(env, 'CHARTER_SWEEP_TO');
  if (!isAddress(sweepTo)) throw new Error('CHARTER_SWEEP_TO must be a valid 0x address (a mixed-case one must match its checksum)');
  const sweepKeep = parseSweepKeep(env.CHARTER_SWEEP_KEEP);
  const wallet = baseUsdcWallet(baseRpcUrl(env), key);
  // The payout run awaits its sends (minutes, with the receipt wait): the ops timer skips while it is in flight,
  // so an operator's resolve never closes an intent a send is still deciding.
  const payouts = guardedPayouts(
    () =>
      payoutOnce({
        ...referralOps,
        cfg: referralCfg,
        // The wallet's free USDC: host channel deposits are already out of it.
        balance: wallet.balance,
        send: baseReferralSend(baseRpcUrl(env), key),
        info: (m) => console.log(`charter-door: ${m}`),
        alert: referralAlert,
        ...(core?.referrals ? { core: core.referrals } : {}),
      }),
    applyOpsLogged,
  );
  // Referral payouts run just before each sweep, and the sweep leaves what referrers are owed in the wallet.
  const stopSweep = startSweep({
    ...wallet,
    keep: sweepKeep,
    to: sweepTo as `0x${string}`,
    log: (m) => console.log(`charter-door: ${m}`),
    alert: async (m) => console.error(`charter-door ${m}`),
    reserve: () => referralStore.totalOwed(),
    ...(referralCfg.bps > 0 ? { before: payouts.run } : {}),
    ...(core?.sweeps ? { core: core.sweeps } : {}),
  });
  // An operator's bind, release or resolve takes effect within a minute, not at the next daily run, and never
  // while a payout run is in flight (the run applies them itself at its start; the first tick after it, the rest).
  const opsTimer = setInterval(() => void payouts.tick(), 60_000);
  opsTimer.unref();
  // A web block or its lifting (`charter-door web block <homeId>`), and what a grant allows, reaches a running lease's host within a minute.
  // Leases are told one after another and a host call can hang to its timeout, so a pass can outlast the minute:
  // guardedPass keeps the next tick from doubling it and repeating the same host calls alongside the first pass.
  const webApplied = new Map<string, WebState>();
  const webPass = guardedPass(() =>
    enforceWeb({
      blocks: webBlocks,
      leases: () => ledger.all().map((l) => ({ leaseId: l.leaseId, stopped: l.stopped, http: l.offer.home?.http === true, staticWeb: registry.get(l.offer.hostId ?? '')?.offer?.home?.staticWeb === true, ...(l.homeId ? { homeId: l.homeId } : {}) })),
      web: async (leaseId, on) => {
        const api = apiOf(offerOfSnapshot(ledger.get(leaseId)!.offer));
        if (!api.web) throw new Error('this host client cannot change a web address');
        await api.web(leaseId, on);
      },
      applied: webApplied,
      grantWeb: (homeId) => grants.grantWeb(homeId),
      log: (m) => console.log(`charter-door: ${m}`),
    }).catch((e: unknown) => console.error(`charter-door web blocks: ${e instanceof Error ? e.message : String(e)}`)),
  );
  const webTimer = setInterval(() => void webPass(), 60_000);
  webTimer.unref();
  // Hourly, and once a minute after start so a restarted door does not wait: each listing's card is read, and a
  // listing whose lease ended or whose card failed for 24 hours comes down. The pass after start skips liveness:
  // a door that was down saw no ticks. Cards are read one after another, so a pass over many listings can outlast
  // the hour; guardedPass keeps the next tick from doubling it.
  const residentsPass = guardedPass((skipLiveness: boolean = false) =>
    checkResidents({
      skipLiveness,
      store: residentStore,
      lease: (id) => ledger.get(id),
      webOff,
      fetchCard,
      now: Date.now,
      log: (m) => console.log(`charter-door: ${m}`),
    }).catch((e: unknown) => console.error(`charter-door residents check: ${e instanceof Error ? e.message : String(e)}`)),
  );
  setInterval(() => void residentsPass(), 3_600_000).unref();
  setTimeout(() => void residentsPass(true), 60_000).unref();
  await new Promise<void>((resolve) => {
    const stop = async () => {
      stopSweep();
      clearInterval(opsTimer);
      // A deploy restart must not kill a payout send mid-flight: wait for the run (its receipt wait is 120 s).
      if (payouts.busy()) {
        console.log('charter-door: referral payout run in flight; waiting up to 130 s before stopping');
        const settled = await waitWhile(payouts.busy, 130_000, (ms) => new Promise((r) => setTimeout(r, ms)));
        if (!settled) console.error('charter-door referral payout run still in flight after 130 s; stopping anyway (an open intent is held at the next start)');
      }
      stopProbes();
      stopReaper();
      void claims.stop();
      // In charge, a tick under way may still need its yes: charter-core ends with the last request, or with the door.
      server.close(() => void core?.stop());
      if (!core?.inCharge) void core?.stop();
      resolve();
    };
    process.once('SIGINT', () => void stop());
    process.once('SIGTERM', () => void stop());
  });
}

if (process.argv[2] === 'unblock') {
  process.exit(unblockCommand(process.argv.slice(3), process.env, Date.now, (m) => console.log(m)));
}

if (process.argv[2] === 'web') {
  process.exit(webCommand(process.argv.slice(3), process.env, Date.now, (m) => console.log(m)));
}

if (process.argv[2] === 'residents') {
  process.exit(residentsCommand(process.argv.slice(3), process.env, (m) => console.log(m)));
}

if (process.argv[2] === 'bounties' && process.argv[3] === 'check') {
  process.exit(await bountyCheckCommand(process.argv.slice(4), process.env, liveCheckDeps, (m) => console.log(m)));
}

if (process.argv[2] === 'bounties') {
  process.exit(bountiesCommand(process.argv.slice(3), process.env, Date.now, (m) => console.log(m)));
}

if (process.argv[2] === 'hosts') {
  process.exit(hostsCommand(process.argv.slice(3), process.env, Date.now, (m) => console.log(m)));
}

if (process.argv[2] === 'referrals') {
  process.exit(referralsCommand(process.argv.slice(3), process.env, Date.now, (m) => console.log(m)));
}

/** `charter-door x402 …` reads only CHARTER_DOOR_PAYER_KEY_FILE, CHARTER_CLAIM_KEY_FILE, CHARTER_DATA_DIR and X402_FACILITATOR_URL. */
async function x402Main(args: string[]): Promise<number> {
  const cfg = x402Config(process.env, privateKeyToAccount(payerKey(process.env)).address);
  const schemes = buildSchemes(cfg);
  // The same idle window the door uses: read from the ledger the door writes (the constructor only reads).
  const ledger = new DoorLedger(join(need(process.env, 'CHARTER_DATA_DIR'), LEDGER_FILE));
  return x402Command(args, claimManager(cfg, schemes), schemes.batch.getStorage(), Date.now, (m) => console.log(m), () => idleMsFor(ledger.all().map((l) => l.offer.intervalSeconds)));
}

const run = process.argv[2] === 'x402' ? x402Main(process.argv.slice(3)).then((code) => process.exit(code)) : main();

run.then(
  () => process.exit(0),
  (e) => {
    console.error(String(e instanceof Error ? e.message : e));
    process.exit(1);
  },
);
