'use client';

import Link from 'next/link';
import { useSpacetimeDB } from 'spacetimedb/react';
import { useMyRole } from '@/lib/stdb';

/**
 * Site-wide note for an identity without a role. The database shows it the
 * owner tables as empty, so without this every page would claim there is
 * nothing there.
 */
export function RoleBanner() {
  const { isActive } = useSpacetimeDB();
  const { role, ready } = useMyRole();
  if (!isActive || !ready || role) return null;
  return (
    <div role="status" className="border-b border-warn/40 bg-warn/10 px-4 py-1.5 text-center text-xs text-ink">
      <span aria-hidden className="text-warn">▲</span> This browser has no role yet, so sessions, trades and orders are hidden from it, not absent.{' '}
      <Link href="/settings" className="text-accent underline">
        How to get a role
      </Link>
    </div>
  );
}
