/**
 * UNCLAIMED SLICE COUNTS (2026 10 11; the operator: "if someone has 100 unclaimed slice in a
 * position, that 100 slice counts towards total circulating on surtur and also towards that
 * address's voting power, so they don't need to claim from their positions to vote").
 *
 * The pizza.fun vaults hold the SLICE they emit until a position claims it, and the DAO keeps
 * the vaults out of circulation — so what a staker had earned but not claimed counted for
 * nothing, and claiming (which resets the proposed HODL boost) was the only way to vote with it.
 * This module reads the vault's OWN RECORDS through espo at a pinned height and computes exactly
 * what cheese-vault's `getPendingRewards` view answers there (apps/contracts/cheese-vault
 * storage.rs `accrual_state` / `vested` / `claimable`):
 *
 *   acc(h)    = /acc_slice + emission × (min(h, farm_end) − /last_accrual) × 1e18 ÷ /total_weight
 *               (only while last_accrual > 0 and total_weight > 0; a MIGRATED vault reads against
 *               the accumulator at the farm's end instead)
 *   vested    = banked_slice + eff_weight × acc ÷ 1e18 − reward_debt
 *   claimable = vested − claimed_slice
 *
 * Positions are supply-1 clones of the deployment's token template, so
 * `essentials.get_orbital_holders { factory }` is "who holds which position" in one indexed read
 * (it lists every clone — member tokens, keys — the vault's record tells positions apart), and
 * `essentials.get_keys { alkane: vault, keys: ["/pos/<id>"…] }` is the vault's record of each.
 * Both take `height`. espo's `get_keys` answers a PAGE whatever the number of keys named, so every
 * page is read and a short answer is refused rather than counted.
 *
 * Nothing here is cached: the node computes once per verdict, the frontend keys it by the tip.
 */
import type { EspoBatchRequest } from './circulating';
import type { NonCirculating } from './types';

/** The vaults whose unclaimed emission counts, and the token template their positions are cloned from. */
export interface VaultPositions {
  /** The vault contracts (the pizza.fun TORTILLA and wTACO vaults), "block:tx". */
  vaults: string[];
  /** The token template every position token is cloned from (pizza-data `token_factory`). */
  tokenFactory: string;
  /**
   * The FORK HEIGHT the rule applies from (0 or absent = always): a read pinned BELOW it answers
   * zero, so proposals and delegators judged at earlier blocks keep the verdicts they had — the
   * same reason the thresholds are fork-height schedules. A live read is always past it.
   */
  fromHeight?: number;
  /**
   * THE 50 / 50 RULE (see `splitPower` below): from `weight.fromHeight` a DAO's voting power is half
   * the SLICE people hold and half the LIVE WEIGHT of the positions in `weight.vaults`.
   */
  weight?: VotingWeightRule;
}

/** The vaults whose positions' weight votes, and the fork height the rule applies from. */
export interface VotingWeightRule {
  /** A subset of `vaults`. Weights of different vaults are summed as they are: name ONE vault unless they share a unit. */
  vaults: string[];
  fromHeight: number;
}

export interface VaultDao {
  vaultPositions?: VaultPositions;
  /** an address the DAO keeps out of circulation has no power: its positions' unclaimed SLICE counts for nothing */
  nonCirculating?: NonCirculating;
}

/** One JSON-RPC batch POST to espo: results keyed by request id (an envelope's `result`). */
export type EspoBatch = (requests: EspoBatchRequest[]) => Promise<Map<string, any>>;

export interface VaultUnclaimed {
  /** Every position's claimable SLICE added up (base units): what joins the circulating supply. */
  total: bigint;
  /** Per holding address: the claimable SLICE of the positions it holds. */
  byAddress: Map<string, bigint>;
  /** The height the figures are as of. */
  height: number;
}

const NONE: VaultUnclaimed = { total: 0n, byAddress: new Map(), height: 0 };

/** keys per get_keys request, and per page (asked explicitly; espo honours it) */
const KEY_CHUNK = 500;
const HOLDERS_LIMIT = 100_000;
const ACC_SCALE = 1_000_000_000_000_000_000n;

/** SchemaPosition (borsh): tier u8, lp / base_weight / fire_paid u128, member (u32 + u64), eff_weight, reward_debt, banked_slice, claimed_slice u128 */
const POS_BASE_WEIGHT = 1 + 16;
const POS_FIRE_PAID = POS_BASE_WEIGHT + 16;
const POS_EFF_WEIGHT = 1 + 16 + 16 + 16 + 12;
const POS_REWARD_DEBT = POS_EFF_WEIGHT + 16;
const POS_BANKED = POS_REWARD_DEBT + 16;
const POS_CLAIMED = POS_BANKED + 16;
const POS_LEN = POS_CLAIMED + 16;

const GLOBAL_KEYS = [
  '/consts',
  '/acc_slice',
  '/last_accrual',
  '/total_weight',
  '/farm_start',
  '/migrated',
  // the live weight's (hodl.rs): the emergency exit, the HODL rules' activation, the Burn2Compound pool
  '/exited',
  '/hodl/activation',
  '/hodl/auto/index',
  '/hodl/auto/weight',
];

/** SchemaHodl (borsh), `/hodl/pos/<id>`: hodl_start u64, burned_weight / burned_slice u128, last_claim u64, auto u8, auto_w0 / auto_g0 u128 (then auto_s0, absent from the first layout) */
const HODL_START = 0;
const HODL_BURNED_WEIGHT = 8;
const HODL_AUTO = 8 + 16 + 16 + 8;
const HODL_AUTO_W0 = HODL_AUTO + 1;
const HODL_AUTO_G0 = HODL_AUTO_W0 + 16;
const HODL_LEN = HODL_AUTO_G0 + 16;
/** SchemaPositionMigration (borsh), `/pm/pos/<id>`: state u8 (2 = migrated), order u64, six u128, boost_bps u128 */
const PM_BOOST_BPS = 1 + 8 + 6 * 16;
const PM_MIGRATED = 2;
const AUTO_INDEX_ONE = 1_000_000_000_000_000_000n;
/** cheese-common SCALE: the FIRE price and the boost multiplier are per 1e8 */
const FIRE_SCALE = 100_000_000n;

const hexBytes = (hex: string): Uint8Array => {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
  return out;
};
const leAt = (b: Uint8Array, offset: number, len: number): bigint => {
  let v = 0n;
  for (let i = len - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[offset + i] ?? 0);
  return v;
};
/** a whole little-endian value, whatever its width (espo gives u64s and u128s as hex) */
const leAll = (hex: string | undefined): bigint => (hex ? leAt(hexBytes(hex), 0, hexBytes(hex).length) : 0n);

/** A per-position storage key of the vault: `prefix` + borsh(AlkaneId { block: u32, tx: u64 }), as hex. */
const recordKeyHex = (prefix: string, id: string): string => {
  const [block, tx] = id.split(':');
  const bytes = new Uint8Array(prefix.length + 12);
  for (let i = 0; i < prefix.length; i++) bytes[i] = prefix.charCodeAt(i);
  const view = new DataView(bytes.buffer);
  view.setUint32(prefix.length, Number(block), true);
  view.setBigUint64(prefix.length + 4, BigInt(tx), true);
  return '0x' + Array.from(bytes, (x) => x.toString(16).padStart(2, '0')).join('');
};

/** The vault's storage key of a position: "/pos/" + borsh(AlkaneId { block: u32, tx: u64 }), as hex. */
export const positionKeyHex = (id: string): string => recordKeyHex('/pos/', id);

export interface VaultGlobals {
  acc: bigint;
  lastAccrual: bigint;
  totalWeight: bigint;
  farmStart: bigint;
  farmBlocks: bigint;
  slicePot: bigint;
  migrated: boolean;
  /** the emergency exit ran: weights are frozen as stored */
  exited: boolean;
  /** FIRE base units per 1e8 of weight for the full 1.5x boost */
  firePriceP: bigint;
  /** the block InitHodl ran at (0 = the HODL rules are off) */
  hodlActivation: bigint;
  /** the Burn2Compound pool: its index (1e18 = 1) and its weight */
  autoIndex: bigint;
  autoWeight: bigint;
}

/** SchemaVaultInit as Initialize stored it: data id, stake_token_key, stake_is_lp, in_program, boost, fire_price_p, tiers, vault_name, slice_pot, farm_blocks … */
function parseConsts(hex: string): { slicePot: bigint; farmBlocks: bigint; firePriceP: bigint } {
  const b = hexBytes(hex);
  let at = 12; // the pizza-data id
  const str = () => {
    const len = Number(leAt(b, at, 4));
    at += 4 + len;
  };
  str(); // stake_token_key
  at += 3; // stake_is_lp, in_program, boost
  const firePriceP = leAt(b, at, 16);
  at += 16;
  const tiers = Number(leAt(b, at, 4));
  at += 4 + tiers * (16 + 8 + 1);
  str(); // vault_name
  const slicePot = leAt(b, at, 16);
  at += 16;
  const farmBlocks = leAt(b, at, 8);
  return { slicePot, farmBlocks, firePriceP };
}

export function parseVaultGlobals(items: Record<string, { key_str?: string; key_hex?: string; value_hex?: string }>): VaultGlobals | null {
  const byKey = new Map<string, string>();
  for (const item of Object.values(items ?? {})) {
    if (item.key_str && item.value_hex) byKey.set(item.key_str, item.value_hex);
  }
  const consts = byKey.get('/consts');
  if (!consts) return null;
  const { slicePot, farmBlocks, firePriceP } = parseConsts(consts);
  const autoIndex = leAll(byKey.get('/hodl/auto/index'));
  return {
    acc: leAll(byKey.get('/acc_slice')),
    lastAccrual: leAll(byKey.get('/last_accrual')),
    totalWeight: leAll(byKey.get('/total_weight')),
    farmStart: leAll(byKey.get('/farm_start')),
    farmBlocks,
    slicePot,
    migrated: leAll(byKey.get('/migrated')) === 1n,
    exited: leAll(byKey.get('/exited')) === 1n,
    firePriceP,
    hodlActivation: leAll(byKey.get('/hodl/activation')),
    autoIndex: autoIndex === 0n ? AUTO_INDEX_ONE : autoIndex,
    autoWeight: leAll(byKey.get('/hodl/auto/weight')),
  };
}

const mulDiv = (a: bigint, b: bigint, c: bigint): bigint => (c === 0n ? 0n : (a * b) / c);

/** The accumulator a position is read against at `height`: the vault's `accrual_state`, or `acc_at_farm_end` once migrated. */
export function accumulatorAt(g: VaultGlobals, height: number): bigint {
  const emission = g.farmBlocks === 0n ? 0n : g.slicePot / g.farmBlocks;
  const farmEnd = g.farmStart === 0n ? 0n : g.farmStart + g.farmBlocks;
  const h = BigInt(height);
  const now = h < farmEnd ? h : farmEnd;
  let acc = g.acc;
  if (now > g.lastAccrual && g.lastAccrual > 0n && g.totalWeight > 0n) {
    acc += mulDiv(emission * (now - g.lastAccrual), ACC_SCALE, g.totalWeight);
  }
  if (g.migrated && g.totalWeight > 0n && farmEnd > now) {
    // frozen weights: the position's figure is exact from now to the farm's end
    acc += mulDiv(emission * (farmEnd - now), ACC_SCALE, g.totalWeight);
  }
  return acc;
}

/** What one position record can still claim at accumulator `acc`: the vault's `claimable`. */
export function claimableOf(recordHex: string, acc: bigint): bigint | null {
  const b = hexBytes(recordHex);
  if (b.length < POS_LEN) return null;
  const effWeight = leAt(b, POS_EFF_WEIGHT, 16);
  const debt = leAt(b, POS_REWARD_DEBT, 16);
  const banked = leAt(b, POS_BANKED, 16);
  const claimed = leAt(b, POS_CLAIMED, 16);
  const gross = mulDiv(effWeight, acc, ACC_SCALE);
  const vested = banked + (gross > debt ? gross - debt : 0n);
  return vested > claimed ? vested - claimed : 0n;
}

/**
 * A position's LIVE WEIGHT at `height`: what cheese-vault would store if the position were touched
 * in that block (hodl.rs `core_weight` / `full_weight`, storage.rs `effective_weight`), whoever
 * touched it last and whenever:
 *
 *   launch = base × (1 + FIRE paid ÷ the full bill × 0.5) × (1 + the provider migration's boost)
 *   core   = launch + burned_weight (+ what the Burn2Compound pool converted for a member:
 *            its share of the pool, `auto_w0 × index ÷ auto_g0`, less the weight it entered with)
 *   weight = core × (10,000 + blocks since the position's HODL start) ÷ 10,000
 *
 * The vault applies the multiplier only at a touch, and the pool carries none (the operator, 2026 12
 * 07: "most people haven't touched their position, yet their weight should still apply") — so this is
 * AHEAD of the vault's stored `eff_weight` until vault v8 accrues it on chain; THE READER CHANGES
 * WITH v8 (docs/vault-v8-continuous-hodl.md: the weight's storage moves under `/v8/`). With the rules
 * off, or the weights frozen (the TGE, the emergency exit), the stored weight is the weight. The
 * pool's SLICE not yet converted is not counted: its weight needs the oracle's price.
 */
export function liveWeightOf(
  g: VaultGlobals,
  height: number,
  posHex: string,
  hodlHex?: string,
  pmHex?: string,
): { weight: bigint; stored: bigint; auto: boolean; hodlBps: bigint } | null {
  const pos = hexBytes(posHex);
  if (pos.length < POS_LEN) return null;
  const hodl = hodlHex ? hexBytes(hodlHex) : null;
  const rec = hodl && hodl.length >= HODL_LEN ? hodl : null;
  const auto = rec !== null && rec[HODL_AUTO] === 1;
  const w0 = rec ? leAt(rec, HODL_AUTO_W0, 16) : 0n;
  const g0 = rec ? leAt(rec, HODL_AUTO_G0, 16) : 0n;
  // a pool member's weight right now (`auto_member_weight`), its own stored weight being 0 meanwhile
  let mine = auto && g0 > 0n ? (w0 * g.autoIndex) / g0 : 0n;
  if (mine > g.autoWeight) mine = g.autoWeight;
  const stored = auto ? mine : leAt(pos, POS_EFF_WEIGHT, 16);
  if (g.hodlActivation === 0n || g.migrated || g.exited) return { weight: stored, stored, auto, hodlBps: 10_000n };

  const base = leAt(pos, POS_BASE_WEIGHT, 16);
  const fire = leAt(pos, POS_FIRE_PAID, 16);
  let launch = base;
  if (fire > 0n && g.firePriceP > 0n) {
    const fullCost = (base * g.firePriceP) / FIRE_SCALE;
    if (fullCost > 0n) {
      const paid = fire < fullCost ? fire : fullCost;
      launch = (base * (FIRE_SCALE + (paid * (FIRE_SCALE / 2n)) / fullCost)) / FIRE_SCALE;
    }
  }
  const pm = pmHex ? hexBytes(pmHex) : null;
  if (pm && pm.length >= PM_BOOST_BPS + 16 && pm[0] === PM_MIGRATED) {
    launch = (launch * (10_000n + leAt(pm, PM_BOOST_BPS, 16))) / 10_000n;
  }
  const burned = rec ? leAt(rec, HODL_BURNED_WEIGHT, 16) : 0n;
  const core = launch + burned + (auto && mine > w0 ? mine - w0 : 0n);
  const recStart = rec ? leAt(rec, HODL_START, 8) : 0n;
  const start = recStart === 0n ? g.hodlActivation : recStart;
  const h = BigInt(height);
  const hodlBps = 10_000n + (h > start ? h - start : 0n);
  return { weight: (core * hodlBps) / 10_000n, stored, auto, hodlBps };
}

const withHeight = (params: Record<string, unknown>, height?: number) =>
  height === undefined ? params : { ...params, height };

const req = (id: string, method: string, params: Record<string, unknown>): EspoBatchRequest => ({
  jsonrpc: '2.0',
  id,
  method,
  params,
});

/** One position as the vaults' records give it at a height. */
export interface VaultPosition {
  /** the position token, "block:tx" */
  id: string;
  vault: string;
  /** the address holding the token */
  holder: string;
  /** SLICE it can still claim (base units) */
  claimable: bigint;
  /** its live weight (`liveWeightOf`); 0 when the read did not ask for weights */
  weight: bigint;
  /** the weight the vault has stored for it (its share of the pool for a Burn2Compound member) */
  storedWeight: bigint;
  /** in Burn2Compound */
  auto: boolean;
  /** the HODL multiplier inside `weight` (10,000 = 1x) */
  hodlBps: bigint;
}

/**
 * Every position of the DAO's vaults at `atHeight` (the tip when omitted), with its holder. With
 * `weightVaults`, the positions of those vaults carry their live weight (two more records each).
 * Positions of an address the DAO keeps out of circulation are left out: they count for nothing.
 */
async function readVaultPositions(
  dao: VaultDao,
  vp: VaultPositions,
  espo: EspoBatch,
  atHeight: number | undefined,
  weightVaults: string[],
): Promise<{ height: number; positions: VaultPosition[] }> {
  // 1) the tip (when live), every vault's accrual globals, the first page of holders
  const first = await espo([
    req('height', 'get_espo_height', {}),
    ...vp.vaults.map((vault, v) =>
      req(`globals-${v}`, 'essentials.get_keys', withHeight({ alkane: vault, keys: GLOBAL_KEYS, limit: 100 }, atHeight)),
    ),
    req('holders-1', 'essentials.get_orbital_holders', withHeight({ factory: vp.tokenFactory, limit: HOLDERS_LIMIT, page: 1 }, atHeight)),
  ]);
  const tip = Number(first.get('height')?.height);
  const height = atHeight ?? tip;
  if (!Number.isInteger(height) || height <= 0) throw new Error('vaultUnclaimed: no height');

  const holders: { address: string; alkanes: string[] }[] = [];
  const takeHolders = (result: any) => {
    if (!result?.ok) throw new Error(`espo get_orbital_holders: ${result?.error ?? 'no result'}`);
    for (const item of result.items ?? []) {
      // a contract holding clones is not a staker
      if (item?.address && (item.type ?? 'address') === 'address') holders.push({ address: item.address, alkanes: item.alkanes ?? [] });
    }
    return Boolean(result.has_more);
  };
  let more = takeHolders(first.get('holders-1'));
  for (let page = 2; more; page++) {
    const r = await espo([req(`holders-${page}`, 'essentials.get_orbital_holders', withHeight({ factory: vp.tokenFactory, limit: HOLDERS_LIMIT, page }, atHeight))]);
    more = takeHolders(r.get(`holders-${page}`));
  }

  const globals = vp.vaults.map((_, v) => parseVaultGlobals(first.get(`globals-${v}`)?.items ?? {}));
  const accs = globals.map((g) => (g ? accumulatorAt(g, height) : null));

  // 2) the vaults' records of every clone id held: an id with a record IS a position
  const candidates = [...new Set(holders.flatMap((h) => h.alkanes))];
  const holderOf = new Map<string, string>();
  for (const h of holders) for (const id of h.alkanes) holderOf.set(id, h.address);

  const PREFIXES = ['/pos/', '/hodl/pos/', '/pm/pos/'] as const;
  // records[vault][prefix]: key hex -> value hex
  const records: Map<string, string>[][] = vp.vaults.map(() => PREFIXES.map(() => new Map()));
  type Chunk = { v: number; k: number; keys: string[]; page: number };
  const chunksOf = (v: number, k: number, ids: string[]): Chunk[] => {
    const out: Chunk[] = [];
    for (let i = 0; i < ids.length; i += KEY_CHUNK) out.push({ v, k, keys: ids.slice(i, i + KEY_CHUNK).map((id) => recordKeyHex(PREFIXES[k], id)), page: 1 });
    return out;
  };
  const readChunks = async (chunks: Chunk[]) => {
   let pending = chunks;
   while (pending.length > 0) {
    const batch = pending;
    pending = [];
    const results = await espo(
      batch.map((c, i) => req(`pos-${i}`, 'essentials.get_keys', withHeight({ alkane: vp.vaults[c.v], keys: c.keys, limit: KEY_CHUNK, page: c.page }, atHeight))),
    );
    batch.forEach((c, i) => {
      const result = results.get(`pos-${i}`);
      if (!result?.ok) throw new Error(`espo get_keys: ${result?.error ?? 'no result'}`);
      for (const item of Object.values(result.items ?? {}) as { key_hex?: string; value_hex?: string }[]) {
        if (item.key_hex && item.value_hex && item.value_hex !== '0x') records[c.v][c.k].set(item.key_hex.toLowerCase(), item.value_hex);
      }
      if (result.has_more) pending.push({ ...c, page: c.page + 1 });
      else if (result.total !== undefined && c.page * KEY_CHUNK < result.total) throw new Error(`espo get_keys: ${result.total} keys, ${c.page * KEY_CHUNK} read`);
    });
   }
  };
  // a vault espo knows nothing of (not initialized at this height) is not read; neither is one whose
  // accumulator is still zero (nothing is claimable there) — unless its WEIGHT is wanted
  const read = vp.vaults.map((vault, v) => globals[v] !== null && (accs[v] !== 0n || weightVaults.includes(vault)));
  await readChunks(vp.vaults.flatMap((_, v) => (read[v] ? chunksOf(v, 0, candidates) : [])));
  // the weight's two side records, only for the ids that ARE positions (most clones are not)
  await readChunks(
    vp.vaults.flatMap((vault, v) => {
      if (!read[v] || !weightVaults.includes(vault)) return [];
      const ids = candidates.filter((id) => records[v][0].has(recordKeyHex('/pos/', id)));
      return [...chunksOf(v, 1, ids), ...chunksOf(v, 2, ids)];
    }),
  );

  // 3) each position's claimable SLICE and weight, under its holder
  const positions: VaultPosition[] = [];
  for (const id of candidates) {
    const holder = holderOf.get(id);
    if (!holder || dao.nonCirculating?.addresses.includes(holder)) continue;
    for (let v = 0; v < vp.vaults.length; v++) {
      const record = records[v][0].get(recordKeyHex('/pos/', id));
      const acc = accs[v];
      const g = globals[v];
      if (!record || acc === null || !g) continue;
      const claimable = claimableOf(record, acc);
      if (claimable === null) continue;
      const weighed = weightVaults.includes(vp.vaults[v])
        ? liveWeightOf(g, height, record, records[v][1].get(recordKeyHex('/hodl/pos/', id)), records[v][2].get(recordKeyHex('/pm/pos/', id)))
        : null;
      positions.push({
        id,
        vault: vp.vaults[v],
        holder,
        claimable,
        weight: weighed?.weight ?? 0n,
        storedWeight: weighed?.stored ?? 0n,
        auto: weighed?.auto ?? false,
        hodlBps: weighed?.hodlBps ?? 10_000n,
      });
    }
  }
  return { height, positions };
}

/**
 * Every position's unclaimed SLICE, by holder and in all, as of `atHeight` (the tip when omitted).
 * A DAO without `vaultPositions` answers zero everywhere.
 */
export async function vaultUnclaimed(dao: VaultDao, espo: EspoBatch, atHeight?: number): Promise<VaultUnclaimed> {
  const vp = dao.vaultPositions;
  if (!vp || vp.vaults.length === 0) return { ...NONE, byAddress: new Map(), height: atHeight ?? 0 };
  // before the fork the rule did not exist: history keeps its verdicts
  if (atHeight !== undefined && vp.fromHeight !== undefined && atHeight < vp.fromHeight) return { ...NONE, byAddress: new Map(), height: atHeight };

  const { height, positions } = await readVaultPositions(dao, vp, espo, atHeight, []);
  const byAddress = new Map<string, bigint>();
  let total = 0n;
  for (const p of positions) {
    if (p.claimable === 0n) continue;
    byAddress.set(p.holder, (byAddress.get(p.holder) ?? 0n) + p.claimable);
    total += p.claimable;
  }
  return { total, byAddress, height };
}

/** `balances` with each address's unclaimed SLICE added (an address only the vault knows joins the map). */
export function addUnclaimed(balances: Map<string, bigint>, unclaimed: VaultUnclaimed): Map<string, bigint> {
  const out = new Map(balances);
  for (const [address, amount] of unclaimed.byAddress) out.set(address, (out.get(address) ?? 0n) + amount);
  return out;
}

/* ── THE 50 / 50 RULE ────────────────────────────────────────────────────────────────────────── */

/**
 * VOTING POWER IS HALF SLICE, HALF VAULT WEIGHT (the operator, 2026 12 07: "the majority of our
 * community members have burn2compound enabled, and therefore have a lot of weight … but no slice
 * because they are burning it … all slice emitted that is currently held by people (not burned)
 * counts as 50% of all available voting weight, while position weight accounts for the other 50%").
 *
 *   S        = the SLICE people hold: every ADDRESS's balance (a contract's is nobody's — the pools,
 *              the burn contract, the vaults) plus every position's unclaimed SLICE, less the
 *              addresses the DAO keeps out of circulation
 *   W        = the live weight of every position held by an address (`liveWeightOf`)
 *   power(a) = SLICE(a) + weight(a) × S ÷ W        — in SLICE units, so the tally is one bigint
 *   total    = 2 × S                               — what every threshold is a percentage of
 *
 * so the SLICE side is exactly half of the total and the weight side the other half (S alone while
 * no position has weight). Read at a pinned height like everything else; `null` when the DAO has no
 * such rule or the height is before its fork — the caller then judges as before.
 */
export interface SplitDao extends VaultDao {
  votingToken: { alkaneId: string };
}

export interface PositionPower {
  id: string;
  vault: string;
  /** live weight, and the weight the vault has stored */
  weight: bigint;
  storedWeight: bigint;
  auto: boolean;
  hodlBps: bigint;
  /** the SLICE it can still claim (part of its holder's SLICE side) */
  unclaimed: bigint;
}

export interface AddressPower {
  /** SLICE in the wallet, and unclaimed in its positions (base units) */
  wallet: bigint;
  unclaimed: bigint;
  /** the live weight of its positions (the vault's weight units) */
  weight: bigint;
  /** that weight as voting power (SLICE units): weight × S ÷ W */
  weightPower: bigint;
  /** wallet + unclaimed + weightPower */
  power: bigint;
  positions: PositionPower[];
}

export interface SplitPower {
  height: number;
  /** S: the SLICE people hold (base units) */
  slice: bigint;
  /** W: the live weight of every position (weight units) */
  weight: bigint;
  /** the base of every threshold: 2 × S (S while W is 0) */
  total: bigint;
  byAddress: Map<string, AddressPower>;
}

const TOKEN_HOLDERS_LIMIT = 1_000_000;

/** The name of the 50 / 50 rule, as a node stores it next to a verdict it reached under it. */
export const SPLIT_RULE = 'split-weight';

/** The rule a proposal that starts at `startBlock` is judged under: its START block decides. */
export function verdictRuleFor(dao: VaultDao, startBlock: number): string {
  const rule = dao.vaultPositions?.weight;
  return rule && rule.vaults.length > 0 && startBlock >= rule.fromHeight ? SPLIT_RULE : 'token';
}

/**
 * Whether a node's verdict may be taken as it is: a proposal judged 50 / 50 needs a verdict the node
 * SAYS it reached under that rule (`verdictRule`, stored with the verdict). A node on an older
 * build, or one whose DAO config did not carry the rule yet, judges the old way without knowing —
 * its verdict has no such mark, also after it is upgraded.
 */
export function verdictTrusted(dao: VaultDao, startBlock: number, verdictRule?: string | null): boolean {
  return verdictRuleFor(dao, startBlock) !== SPLIT_RULE || verdictRule === SPLIT_RULE;
}

export interface SplitOptions {
  /**
   * A PROPOSAL IS JUDGED BY THE RULE IN FORCE AT ITS START BLOCK (the operator, 2026 12 07: "it has
   * to be backwards compatible also to the previous polls that were only slice or vault slice"): a
   * poll opened before the fork is tallied the way it was opened — SLICE, and unclaimed SLICE —
   * even when its votes and its end block fall after it. Pass the proposal's start block here and
   * the rule is decided by IT, whatever height the figures are read at.
   */
  ruleHeight?: number;
  /**
   * Answer the snapshot whatever the fork height — for DISPLAY before the rule applies (an
   * address's page); a judgement never passes it.
   */
  preview?: boolean;
  /**
   * How long a LIVE snapshot may be reused (ms; 0 = only while it is being read). A node admitting
   * votes passes a few seconds; the site passes nothing — its queries are keyed by the tip and kept
   * for the block, and a reused read from before the block would be stored as the new block's.
   */
  liveMs?: number;
}

export async function splitPower(dao: SplitDao, espo: EspoBatch, atHeight?: number, opts: SplitOptions = {}): Promise<SplitPower | null> {
  const vp = dao.vaultPositions;
  const rule = vp?.weight;
  if (!vp || !rule || rule.vaults.length === 0) return null;
  const gate = opts.ruleHeight ?? atHeight;
  if (!opts.preview && gate !== undefined && gate < rule.fromHeight) return null;
  if (!opts.preview && gate === undefined) {
    // a live read before the fork is judged as before, and costs one height read to find out
    const tip = Number((await espo([req('height', 'get_espo_height', {})])).get('height')?.height);
    if (!Number.isInteger(tip) || tip <= 0) throw new Error('splitPower: no height');
    if (tip < rule.fromHeight) return null;
  }

  return splitSnapshot(dao, vp, rule, espo, atHeight, opts.liveMs ?? 0);
}

/**
 * ONE READ PER (DAO, HEIGHT): a snapshot is the whole DAO's — every holder, every position — and a
 * vote, a threshold check and a page all ask for the same one, so it is shared (in flight too). A
 * pinned height never changes and is kept a while; a live read is shared while in flight and reused
 * for `liveMs`. A snapshot with an empty side is never kept: espo's view of the tip's block may not
 * be there yet. THE SNAPSHOT IS SHARED — a caller never mutates it.
 */
const SNAPSHOT_PINNED_MS = 600_000;
const SNAPSHOT_MAX = 32;
const snapshots = new Map<string, { until: number; settled: boolean; value: Promise<SplitPower> }>();

function splitSnapshot(dao: SplitDao, vp: VaultPositions, rule: VotingWeightRule, espo: EspoBatch, atHeight: number | undefined, liveMs: number): Promise<SplitPower> {
  const source = (dao as { espoUrl?: string; espoNetwork?: string }).espoUrl ?? (dao as { espoNetwork?: string }).espoNetwork ?? '';
  const key = JSON.stringify([source, dao.votingToken.alkaneId, vp.vaults, vp.tokenFactory, rule.vaults, dao.nonCirculating?.addresses ?? [], atHeight ?? 'live']);
  const now = Date.now();
  const hit = snapshots.get(key);
  // a live read is reused only by a caller that allows it, and never for longer than IT allows
  const fresh = hit && (atHeight === undefined ? hit.until - SNAPSHOT_PINNED_MS + liveMs > now : hit.until > now);
  if (hit && (!hit.settled || fresh)) return hit.value;
  const value = readSplit(dao, vp, rule, espo, atHeight);
  const entry = { until: now + SNAPSHOT_PINNED_MS, settled: false, value };
  snapshots.set(key, entry);
  value.then(
    (snapshot) => {
      entry.settled = true;
      // an empty side is espo not having the block's view yet (holders without positions, or
      // neither): never kept, so the next read asks again
      if ((snapshot.slice === 0n || snapshot.weight === 0n) && snapshots.get(key)?.value === value) snapshots.delete(key);
    },
    () => {
      if (snapshots.get(key)?.value === value) snapshots.delete(key);
    },
  );
  if (snapshots.size > SNAPSHOT_MAX) {
    for (const [k, entry] of snapshots) {
      if (snapshots.size <= SNAPSHOT_MAX) break;
      if (entry.value !== value) snapshots.delete(k);
    }
  }
  return value;
}

async function readSplit(dao: SplitDao, vp: VaultPositions, rule: VotingWeightRule, espo: EspoBatch, atHeight?: number): Promise<SplitPower> {
  const [{ height, positions }, tokenHolders] = await Promise.all([
    readVaultPositions(dao, vp, espo, atHeight, rule.vaults),
    espo([req('holders', 'essentials.get_holders', withHeight({ alkane: dao.votingToken.alkaneId, page: 1, limit: TOKEN_HOLDERS_LIMIT }, atHeight))]),
  ]);
  const held = tokenHolders.get('holders');
  if (!held?.ok) throw new Error(`espo get_holders: ${held?.error ?? 'no result'}`);
  if (held.has_more) throw new Error('espo get_holders: more holders than one page');

  const byAddress = new Map<string, AddressPower>();
  const entry = (address: string): AddressPower => {
    let e = byAddress.get(address);
    if (!e) {
      e = { wallet: 0n, unclaimed: 0n, weight: 0n, weightPower: 0n, power: 0n, positions: [] };
      byAddress.set(address, e);
    }
    return e;
  };
  let slice = 0n;
  let weight = 0n;
  for (const item of held.items ?? []) {
    if (item?.type !== 'address' || typeof item.address !== 'string') continue;
    if (dao.nonCirculating?.addresses.includes(item.address)) continue;
    const amount = BigInt(String(item.amount ?? 0));
    if (amount === 0n) continue;
    entry(item.address).wallet += amount;
    slice += amount;
  }
  for (const p of positions) {
    if (p.claimable === 0n && p.weight === 0n) continue;
    const e = entry(p.holder);
    e.unclaimed += p.claimable;
    e.weight += p.weight;
    e.positions.push({ id: p.id, vault: p.vault, weight: p.weight, storedWeight: p.storedWeight, auto: p.auto, hodlBps: p.hodlBps, unclaimed: p.claimable });
    slice += p.claimable;
    weight += p.weight;
  }
  for (const e of byAddress.values()) {
    e.weightPower = weight === 0n ? 0n : (e.weight * slice) / weight;
    e.power = e.wallet + e.unclaimed + e.weightPower;
    e.positions.sort((a, b) => (a.weight === b.weight ? 0 : a.weight > b.weight ? -1 : 1));
  }
  return { height, slice, weight, total: weight === 0n ? slice : 2n * slice, byAddress };
}

/** An address's power under the rule (zero for one the snapshot does not know). */
export function powerOf(split: SplitPower, address: string): bigint {
  return split.byAddress.get(address)?.power ?? 0n;
}
