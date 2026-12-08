'use client';

/**
 * The unit of voting power: "VP". A DAO's power is not its token any more (the pizza DAO's is half
 * SLICE, half vault weight), so a power figure never carries the token's icon — only an amount OF
 * the token does (a wallet balance, reserves, a transfer).
 */

import { useI18n } from '@/hooks/useI18n';

export default function VpUnit({ size = 'xs' }: { size?: 'xs' | 'lg' }) {
  const { t } = useI18n();
  return (
    <span
      title={t('unit.vpTitle')}
      className={`${size === 'lg' ? 'text-base' : 'text-xs'} font-medium text-[color:var(--oa-ink-secondary)] shrink-0`}
    >
      {t('unit.vp')}
    </span>
  );
}
