'use client';

import { usePathname, useRouter } from 'next/navigation';
import { Tabs } from '@/components/ui';
import { ConfirmationsCard, FunnelCard, GatesCard } from './decisions';
import { EquitiesTab } from './equities';
import { EvidenceTab } from './evidence';
import { ExecutionCard, ExitsCard } from './execution';
import { ForecastsTab } from './forecasts';
import { OpportunitiesTab } from './opportunities';
import { Connected, KindTag, OwnerOnly } from './parts';
import { LiveCards } from './readiness';
import { ShadowTab } from './shadow';
import { BudgetCard, ReflexCard, StrategyCard } from './strategies';

const TABS = [
  { id: 'results', label: 'Readiness & strategies' },
  { id: 'decisions', label: 'Decisions & gates' },
  { id: 'execution', label: 'Execution' },
  { id: 'forecasts', label: 'Forecasts' },
  { id: 'opportunities', label: 'Opportunities' },
  { id: 'shadow', label: 'Shadow tests' },
  { id: 'equities', label: 'Equities' },
  { id: 'evidence', label: 'Backtests & feeds' },
] as const;
export type RecordTab = (typeof TABS)[number]['id'];

export const recordTab = (raw: string | null): RecordTab => TABS.find(t => t.id === raw)?.id ?? 'results';

/** The results report, live and read-only. A tab's tables are subscribed only while it is open. */
export function RecordView({ tab }: { tab: RecordTab }) {
  const router = useRouter();
  const pathname = usePathname();
  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-lg font-semibold">Record</h1>
        <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted">
          Is any of this making money? <KindTag kind="result" /> happened; <KindTag kind="estimate" /> is modelled and never added to a result.
        </p>
      </div>
      <Tabs tabs={[...TABS]} value={tab} onChange={t => router.replace(t === 'results' ? pathname : `${pathname}?tab=${t}`, { scroll: false })} />
      <div role="tabpanel" aria-label={TABS.find(t => t.id === tab)!.label} className="space-y-4">
        <Connected>
          {tab === 'results' && (
            <OwnerOnly what="Sessions, trades and decisions">
              <LiveCards />
              <StrategyCard />
              <ReflexCard />
              <BudgetCard />
            </OwnerOnly>
          )}
          {tab === 'decisions' && (
            <>
              <OwnerOnly what="Decisions and their scores">
                <FunnelCard />
                <GatesCard />
              </OwnerOnly>
              <ConfirmationsCard />
            </>
          )}
          {tab === 'execution' && (
            <OwnerOnly what="Orders and positions">
              <ExecutionCard />
              <ExitsCard />
            </OwnerOnly>
          )}
          {tab === 'forecasts' && <ForecastsTab />}
          {tab === 'opportunities' && <OpportunitiesTab />}
          {tab === 'shadow' && <ShadowTab />}
          {tab === 'equities' && <EquitiesTab />}
          {tab === 'evidence' && <EvidenceTab />}
        </Connected>
      </div>
    </div>
  );
}
