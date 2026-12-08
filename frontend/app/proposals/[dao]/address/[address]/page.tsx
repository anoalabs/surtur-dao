'use client';

/**
 * An address's page for ONE DAO: its voting power and where it comes from. Under the 50 / 50 rule
 * (shared `vaultPower.ts` `splitPower`) half of all power is the SLICE people hold and half is the
 * live weight of vault positions, so the page says how much of this address's power is SLICE (in
 * the wallet, unclaimed in its positions) and how much is weight, position by position. A DAO
 * without the rule shows the address's voting-token balance and nothing else.
 */

import { useMemo } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import { getDao } from '@/daos';
import { fetchSplitPower, fetchSupplyAndHolders } from '@/lib/dao/governance';
import { useEspoHeight } from '@/hooks/useEspoHeight';
import { useVendorWallet } from '@/context/VendorWalletContext';
import { useI18n } from '@/hooks/useI18n';
import { formatTokenCompact } from '@/lib/dao/format';
import { explorerAddressUrl } from '@/lib/config';
import { PhArrowUpRight } from '@/components/PhosphorIcons';
import Skeleton from '@/components/Skeleton';
import TokenIcon from '@/components/TokenIcon';

/** a ÷ b as a percentage with two decimals ("12.34%"); "0%" for an empty base */
function pctOf(a: bigint, b: bigint): string {
  if (b <= 0n) return '0%';
  const bps = Number((a * 1_000_000n) / b) / 10_000;
  return `${bps.toLocaleString(undefined, { maximumFractionDigits: 2 })}%`;
}

export default function AddressPowerPage() {
  const params = useParams<{ dao: string; address: string }>();
  const dao = getDao(params?.dao);
  const address = useMemo(() => {
    try {
      return decodeURIComponent(params?.address ?? '');
    } catch {
      return params?.address ?? '';
    }
  }, [params?.address]);
  const { t, p } = useI18n();
  const router = useRouter();
  const { session } = useVendorWallet();

  const goBack = () => {
    if (window.history.length > 1) router.back();
    else router.push(p(`/proposals/${dao?.id}`));
  };

  const { data: tipData } = useEspoHeight(dao?.espoNetwork);
  const height = tipData ?? null;
  const rule = dao?.vaultPositions?.weight;

  // the 50 / 50 snapshot (a preview before its fork height); a DAO without the rule reads its holders
  const splitQuery = useQuery({
    queryKey: ['espo', dao?.espoNetwork, 'split-power', dao?.id, height],
    queryFn: () => fetchSplitPower(dao!),
    enabled: !!dao && !!rule && height !== null,
    staleTime: Infinity,
    placeholderData: (prev) => prev,
  });
  const holdersQuery = useQuery({
    queryKey: ['espo', dao?.espoNetwork, 'supply-holders', dao?.id, height],
    queryFn: () => fetchSupplyAndHolders(dao!),
    enabled: !!dao && !rule && height !== null,
    staleTime: Infinity,
    placeholderData: (prev) => prev,
  });

  const view = useMemo(() => {
    if (rule) {
      const split = splitQuery.data;
      if (!split) return null;
      const mine = split.byAddress.get(address);
      const slice = (mine?.wallet ?? 0n) + (mine?.unclaimed ?? 0n);
      return {
        power: mine?.power ?? 0n,
        total: split.total,
        slice,
        wallet: mine?.wallet ?? 0n,
        unclaimed: mine?.unclaimed ?? 0n,
        weight: mine?.weight ?? 0n,
        weightPower: mine?.weightPower ?? 0n,
        allWeight: split.weight,
        positions: mine?.positions ?? [],
      };
    }
    const data = holdersQuery.data;
    if (!data) return null;
    const amount = data.holders.find((h) => h.address === address)?.amount ?? 0n;
    return { power: amount, total: data.supply, slice: amount, wallet: amount, unclaimed: 0n, weight: 0n, weightPower: 0n, allWeight: 0n, positions: [] };
  }, [rule, splitQuery.data, holdersQuery.data, address]);

  if (!dao) {
    return (
      <main className="max-w-3xl mx-auto px-5 py-10 text-sm text-[color:var(--oa-ink-secondary)]">
        {t('dao.notFound')}
      </main>
    );
  }

  const failed = (rule ? splitQuery.isError : holdersQuery.isError) && !view;
  const symbol = dao.votingToken.symbol;
  const icon = <TokenIcon id={dao.votingToken.alkaneId} symbol={symbol} size="xs" />;
  const pending = rule && height !== null && height < rule.fromHeight;
  const slicePct = view && view.power > 0n ? Number((view.slice * 10_000n) / view.power) / 100 : 0;

  return (
    <main className="max-w-3xl mx-auto px-5 py-10 flex flex-col gap-6">
      <div>
        <button type="button" className="oa-btn-ghost !px-2 -ml-2" onClick={goBack}>
          <ArrowLeft size={15} />
          {t('dlg.backToDao')}
        </button>
      </div>

      <section className="rounded-2xl overflow-hidden bg-[color:var(--oa-bg-raised)]">
        <div className="p-6">
          <div className="text-sm text-[color:var(--oa-ink-secondary)]">
            {t('addr.title')}
            {session && session.account.address === address && (
              <span className="ml-1 text-[color:var(--oa-ink-tertiary)]">{t('votes.you')}</span>
            )}
          </div>
          <h1 className="mt-1 text-lg font-semibold tracking-tight break-all">{address}</h1>
          <a
            href={explorerAddressUrl(address)}
            target="_blank"
            rel="noopener noreferrer"
            className="oa-hoverable mt-2 inline-flex items-center gap-1 text-sm text-[color:var(--oa-ink-secondary)] hover:underline"
          >
            {t('addr.viewOnEspo')}
            <PhArrowUpRight size={13} />
          </a>

          <div className="mt-5">
            <div className="text-sm text-[color:var(--oa-ink-secondary)]">
              {pending ? t('addr.powerFrom', { height: rule.fromHeight.toLocaleString() }) : t('addr.power')}
            </div>
            {failed ? (
              <div className="mt-1 text-sm text-[color:var(--oa-ink-secondary)]">{t('addr.loadError')}</div>
            ) : view === null ? (
              <Skeleton className="mt-2 h-8 w-40" />
            ) : (
              <>
                <div className="mt-1 text-3xl font-semibold tabular-nums flex items-center gap-2">
                  {formatTokenCompact(view.power)}
                  <TokenIcon id={dao.votingToken.alkaneId} symbol={symbol} size="sm" />
                </div>
                <div className="mt-1 text-sm text-[color:var(--oa-ink-secondary)] tabular-nums">
                  {view.power > 0n ? t('addr.share', { pct: pctOf(view.power, view.total) }) : t('addr.noPower')}
                </div>
              </>
            )}
          </div>
        </div>
      </section>

      {rule && view !== null && (
        <section className="rounded-2xl overflow-hidden bg-[color:var(--oa-bg-raised)]">
          <div className="px-5 py-3 border-b border-[color:var(--oa-border)] text-sm font-medium">
            {t('addr.breakdown')}
          </div>
          <div className="p-5 flex flex-col gap-5">
            {view.power > 0n && (
              <div className="h-2 rounded-full overflow-hidden flex bg-[color:var(--oa-bg-subtle)]">
                <div className="h-full bg-[color:var(--oa-ink)]" style={{ width: `${slicePct}%` }} />
                <div className="h-full bg-[color:var(--oa-ink-tertiary)]" style={{ width: `${100 - slicePct}%` }} />
              </div>
            )}

            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm font-medium flex items-center gap-2">
                  <span className="h-2 w-2 rounded-full bg-[color:var(--oa-ink)]" />
                  {t('addr.fromSlice', { symbol })}
                  <span className="text-xs font-normal text-[color:var(--oa-ink-tertiary)] tabular-nums">
                    {t('addr.ofPower', { pct: pctOf(view.slice, view.power) })}
                  </span>
                </span>
                <span className="text-sm font-medium tabular-nums flex items-center gap-1.5">
                  {formatTokenCompact(view.slice)}
                  {icon}
                </span>
              </div>
              <div className="pl-4 flex items-center justify-between gap-3 text-sm text-[color:var(--oa-ink-secondary)]">
                <span>{t('addr.wallet')}</span>
                <span className="tabular-nums">{formatTokenCompact(view.wallet)}</span>
              </div>
              <div className="pl-4 flex items-center justify-between gap-3 text-sm text-[color:var(--oa-ink-secondary)]">
                <span>{t('addr.unclaimed')}</span>
                <span className="tabular-nums">{formatTokenCompact(view.unclaimed)}</span>
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm font-medium flex items-center gap-2">
                  <span className="h-2 w-2 rounded-full bg-[color:var(--oa-ink-tertiary)]" />
                  {t('addr.fromWeight')}
                  <span className="text-xs font-normal text-[color:var(--oa-ink-tertiary)] tabular-nums">
                    {t('addr.ofPower', { pct: pctOf(view.weightPower, view.power) })}
                  </span>
                </span>
                <span className="text-sm font-medium tabular-nums flex items-center gap-1.5">
                  {formatTokenCompact(view.weightPower)}
                  {icon}
                </span>
              </div>
              <div className="pl-4 flex items-center justify-between gap-3 text-sm text-[color:var(--oa-ink-secondary)]">
                <span>{t('addr.weight')}</span>
                <span className="tabular-nums">{formatTokenCompact(view.weight)}</span>
              </div>
              <div className="pl-4 flex items-center justify-between gap-3 text-sm text-[color:var(--oa-ink-secondary)]">
                <span>{t('addr.weightShare')}</span>
                <span className="tabular-nums">{pctOf(view.weight, view.allWeight)}</span>
              </div>
            </div>

            <p className="text-xs text-[color:var(--oa-ink-tertiary)]">
              {t('addr.rule', { symbol })}
              {pending && <> {t('addr.ruleFrom', { symbol, height: rule.fromHeight.toLocaleString() })}</>}
            </p>
          </div>
        </section>
      )}

      {rule && view !== null && (
        <section className="rounded-2xl overflow-hidden bg-[color:var(--oa-bg-raised)]">
          <div className="px-5 py-3 border-b border-[color:var(--oa-border)] text-sm font-medium">
            {t('addr.positions')}
            <span className="ml-1.5 text-[color:var(--oa-ink-tertiary)] tabular-nums">
              {view.positions.length.toLocaleString()}
            </span>
          </div>
          <div className="divide-y divide-[color:var(--oa-border)]">
            {view.positions.length === 0 && (
              <div className="px-5 py-4 text-sm text-[color:var(--oa-ink-secondary)]">{t('addr.noPositions')}</div>
            )}
            {view.positions.map((pos) => (
              <div key={`${pos.vault}-${pos.id}`} className="px-5 py-3.5 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-sm font-medium flex items-center gap-2 flex-wrap">
                    {t('addr.position', { id: pos.id })}
                    {pos.auto && (
                      <span className="text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded-full bg-[color:var(--oa-bg-subtle)] text-[color:var(--oa-ink-secondary)]">
                        {t('addr.auto')}
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 text-xs text-[color:var(--oa-ink-secondary)] tabular-nums">
                    {t('addr.weightUnits', { amount: formatTokenCompact(pos.weight) })}
                    {' · '}
                    {t('addr.hodl', { mult: (Number(pos.hodlBps) / 10_000).toLocaleString(undefined, { maximumFractionDigits: 2 }) })}
                    {pos.unclaimed > 0n && (
                      <>
                        {' · '}
                        {t('addr.posUnclaimed', { amount: formatTokenCompact(pos.unclaimed), symbol })}
                      </>
                    )}
                  </div>
                </div>
                <div className="text-sm font-medium tabular-nums shrink-0 flex items-center gap-1.5">
                  {formatTokenCompact(view.allWeight > 0n && view.total > 0n ? (pos.weight * (view.total / 2n)) / view.allWeight : 0n)}
                  {icon}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </main>
  );
}
