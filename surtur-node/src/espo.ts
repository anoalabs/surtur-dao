/**
 * Espo reads for validation — same versioned-DB semantics as the frontend:
 * pass `height` to read the world as of a block.
 */

import { isNonCirculatingAddress, nonCirculatingRequests, powerOf, splitPower, subtractNonCirculating, vaultUnclaimed } from '@surtur/shared';
import {
  computeDelegatedTally,
  resolveDelegationState,
  resolveThreshold,
  thresholdPower,
  type DelegationActionWire,
  type OrchestratorDao,
  type VoteWire,
} from '@surtur/shared';

/** a live snapshot serves every vote and threshold check of the next seconds (a block is ten minutes) */
const LIVE_SNAPSHOT_MS = 15_000;

async function espoBatch(espoUrl: string, requests: any[]): Promise<Map<string, any>> {
  const res = await fetch(espoUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(requests),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`espo ${res.status}`);
  const json = await res.json();
  const envelopes: any[] = Array.isArray(json) ? json : [json];
  return new Map(envelopes.map((e: any) => [String(e?.id), e?.result]));
}

export async function fetchEspoTip(espoUrl: string): Promise<number> {
  const results = await espoBatch(espoUrl, [
    { jsonrpc: '2.0', id: 'height', method: 'get_espo_height', params: {} },
  ]);
  const height = Number(results.get('height')?.height);
  if (!Number.isInteger(height) || height <= 0) throw new Error('bad espo height');
  return height;
}

function votingBalanceOf(dao: OrchestratorDao, balancesResult: any): bigint {
  return BigInt(String(balancesResult?.balances?.[dao.votingToken.alkaneId] ?? 0));
}

/**
 * The proposal-opening threshold, checked at the proposal's start block via
 * espo's versioned DB. If the start block is still in the future (espo
 * can't answer for unmined heights) the check runs at the latest state.
 */
export async function proposerMeetsThreshold(
  dao: OrchestratorDao,
  proposer: string,
  startBlock: number,
  /** Delegation members whose balances count toward the proposer's
   *  share (a delegation owner proposes with delegated power). */
  memberAddresses: string[] = [],
): Promise<boolean> {
  // The schedule entry in force AT the start block — later forks never
  // re-judge older proposals.
  const pctg = resolveThreshold(dao.proposalThreshold, startBlock);
  if (pctg <= 0) return true;
  return shareMeets(dao, proposer, pctg, startBlock, memberAddresses);
}

/**
 * held-vs-threshold at a pinned height, with two fallbacks:
 *  - the pinned query THROWS (height beyond the tip) → run live;
 *  - the pinned query answers supply=0 while the height is within ±5 of
 *    the tip → espo's versioned view isn't materialized for that block
 *    yet (the exact-tip race) → run live. Genuinely-old zero-supply
 *    heights stay a hard fail — history can't be judged by today's
 *    balances.
 */
async function shareMeets(
  dao: OrchestratorDao,
  address: string,
  pctg: number,
  atBlock: number,
  extraAddresses: string[] = [],
): Promise<boolean> {
  const run = async (height?: number) => {
    const h = height !== undefined ? { height } : {};
    // THE 50 / 50 RULE (from its fork height): half SLICE, half vault weight — the snapshot carries
    // every address's power and the base the threshold is a share of
    // THE RULE IS THE ONE OF THE BLOCK BEING JUDGED (`atBlock`), also when the figures are read live
    // because that block is not mined yet: a proposal starting past the fork is judged 50 / 50
    // even while the tip is before it, and the site's later pinned re-check agrees
    const split = await splitPower(dao, (r) => espoBatch(dao.espoUrl, r), height, { ruleHeight: atBlock, liveMs: LIVE_SNAPSHOT_MS });
    if (split) {
      return {
        supply: split.total,
        held: [address, ...extraAddresses].reduce((sum, a) => sum + powerOf(split, a), 0n),
      };
    }
    const results = await espoBatch(dao.espoUrl, [
      {
        jsonrpc: '2.0',
        id: 'supply',
        method: 'essentials.get_circulating_supply',
        params: { alkane: dao.votingToken.alkaneId, ...h },
      },
      ...nonCirculatingRequests(dao, height),
      {
        jsonrpc: '2.0',
        id: 'balance',
        method: 'essentials.get_address_balances',
        params: { address, ...h },
      },
      ...extraAddresses.map((extra, i) => ({
        jsonrpc: '2.0' as const,
        id: `extra-${i}`,
        method: 'essentials.get_address_balances',
        params: { address: extra, ...h },
      })),
    ]);
    // UNCLAIMED SLICE COUNTS: the vaults' unclaimed emission at the same height joins the supply,
    // and the address's (and its members') positions' unclaimed joins what it holds
    const unclaimed = dao.vaultPositions ? await vaultUnclaimed(dao, (r) => espoBatch(dao.espoUrl, r), height) : null;
    const unclaimedOf = (a: string) => unclaimed?.byAddress.get(a) ?? 0n;
    // an address the DAO keeps out of circulation holds nothing that counts
    let held = isNonCirculatingAddress(dao, address) ? 0n : votingBalanceOf(dao, results.get('balance')) + unclaimedOf(address);
    extraAddresses.forEach((extra, i) => {
      if (!isNonCirculatingAddress(dao, extra)) held += votingBalanceOf(dao, results.get(`extra-${i}`)) + unclaimedOf(extra);
    });
    return {
      supply: subtractNonCirculating(dao, BigInt(String(results.get('supply')?.supply ?? 0)), results) + (unclaimed?.total ?? 0n),
      held,
    };
  };

  let state: { supply: bigint; held: bigint };
  try {
    state = await run(atBlock);
  } catch {
    // Block likely beyond the tip — fall back to the latest state.
    state = await run();
  }
  if (state.supply <= 0n) {
    const tip = await fetchEspoTip(dao.espoUrl);
    if (Math.abs(atBlock - tip) <= 5) state = await run();
  }
  if (state.supply <= 0n) return false;
  return state.held >= thresholdPower(state.supply, pctg);
}

/** A vote is valid from any address holding ANY amount of the voting token — in its wallet, or unclaimed in a vault position — or, under the 50 / 50 rule, any vault weight. */
export async function voterHoldsToken(dao: OrchestratorDao, address: string, proposalStartBlock: number): Promise<boolean> {
  // an address the DAO keeps out of circulation cannot vote
  if (isNonCirculatingAddress(dao, address)) return false;
  const results = await espoBatch(dao.espoUrl, [
    {
      jsonrpc: '2.0',
      id: 'balance',
      method: 'essentials.get_address_balances',
      params: { address },
    },
  ]);
  if (votingBalanceOf(dao, results.get('balance')) > 0n) return true;
  if (!dao.vaultPositions) return false;
  // the proposal's own rule: one opened before the fork takes no weight-only voter
  const split = await splitPower(dao, (r) => espoBatch(dao.espoUrl, r), undefined, { ruleHeight: proposalStartBlock, liveMs: LIVE_SNAPSHOT_MS });
  if (split) return powerOf(split, address) > 0n;
  const unclaimed = await vaultUnclaimed(dao, (r) => espoBatch(dao.espoUrl, r));
  return (unclaimed.byAddress.get(address) ?? 0n) > 0n;
}

/**
 * Whether `creator` held the DAO's delegatorThreshold share at the
 * delegation's creation block — same shape as proposerMeetsThreshold
 * but against the delegator schedule.
 */
export async function delegatorMeetsThreshold(
  dao: OrchestratorDao,
  creator: string,
  createdAtBlock: number,
): Promise<boolean> {
  const pctg = resolveThreshold(dao.delegatorThreshold ?? [], createdAtBlock);
  if (pctg <= 0) return true;
  return shareMeets(dao, creator, pctg, createdAtBlock);
}

/**
 * Verdict for an ended proposal, computed from the node's stored votes and
 * the world pinned at the end block (immutable, so the persisted status is
 * final).
 */
export async function computeVerdict(
  dao: OrchestratorDao,
  /** decides the rule: a proposal opened before the 50 / 50 fork is tallied as it was opened */
  startBlock: number,
  endBlock: number,
  votes: VoteWire[],
  actions: DelegationActionWire[],
  delegatorsBySigner: Map<string, string>,
): Promise<'passed' | 'rejected'> {
  // Addresses whose balances matter for FOR power: non-delegated FOR
  // voters, plus every joined member of a delegator whose signer voted
  // FOR (their balances ride the delegator's vote).
  const state = resolveDelegationState(actions, endBlock);
  const forVoters = votes.filter((v) => v.choice === 'for' && !state.has(v.address));
  const priced = new Set<string>(forVoters.map((v) => v.address));
  const forDelegatorIds = new Set(
    forVoters
      .map((v) => delegatorsBySigner.get(v.address))
      .filter((id): id is string => id !== undefined),
  );
  for (const [member, delegatorId] of state) {
    if (forDelegatorIds.has(delegatorId)) priced.add(member);
  }

  const addresses = [...priced];
  // Pass threshold in force AT the end block — finalized verdicts are
  // immune to later fork entries.
  const pctg = resolveThreshold(dao.votePassThreshold, endBlock);

  // THE 50 / 50 RULE at the end block, for a proposal that STARTED past its fork: each priced
  // address's power is its SLICE plus its vault weight, the base is the snapshot's total
  const split = await splitPower(dao, (r) => espoBatch(dao.espoUrl, r), endBlock, { ruleHeight: startBlock });
  if (split) {
    // an EMPTY snapshot is espo not having the end block's view yet, never a DAO without holders:
    // a zero base would pass anything (0 >= 0) and the verdict is persisted — refuse, retry later
    if (split.total <= 0n || split.weight <= 0n) throw new Error(`no voting power read at block ${endBlock} — retrying`);
    const tally = computeDelegatedTally({
      votes: votes.filter((v) => v.choice === 'for'),
      balances: new Map(addresses.map((address) => [address, powerOf(split, address)])),
      actions,
      delegatorsBySigner,
      evalHeight: endBlock,
    });
    return tally.forPower >= thresholdPower(split.total, pctg) ? 'passed' : 'rejected';
  }

  const requests: any[] = [
    {
      jsonrpc: '2.0',
      id: 'supply',
      method: 'essentials.get_circulating_supply',
      params: { alkane: dao.votingToken.alkaneId, height: endBlock },
    },
    ...nonCirculatingRequests(dao, endBlock),
    ...addresses.map((address, i) => ({
      jsonrpc: '2.0',
      id: `bal-${i}`,
      method: 'essentials.get_address_balances',
      params: { address, height: endBlock },
    })),
  ];
  const results = await espoBatch(dao.espoUrl, requests);
  // the vaults' unclaimed SLICE at the end block: the supply and every priced address's balance
  const unclaimed = dao.vaultPositions ? await vaultUnclaimed(dao, (r) => espoBatch(dao.espoUrl, r), endBlock) : null;
  const supply = subtractNonCirculating(dao, BigInt(String(results.get('supply')?.supply ?? 0)), results) + (unclaimed?.total ?? 0n);
  const balances = new Map<string, bigint>();
  addresses.forEach((address, i) => {
    // an excluded address's balance carries no power, however it voted
    balances.set(
      address,
      isNonCirculatingAddress(dao, address) ? 0n : votingBalanceOf(dao, results.get(`bal-${i}`)) + (unclaimed?.byAddress.get(address) ?? 0n),
    );
  });

  const tally = computeDelegatedTally({
    votes: votes.filter((v) => v.choice === 'for'),
    balances,
    actions,
    delegatorsBySigner,
    evalHeight: endBlock,
  });

  return tally.forPower >= thresholdPower(supply, pctg) ? 'passed' : 'rejected';
}
