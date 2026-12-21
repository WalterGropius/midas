'use client';

import { Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { RecordView, recordTab } from '@/features/record/record-view';

function RecordRoute() {
  return <RecordView tab={recordTab(useSearchParams().get('tab'))} />;
}

export default function RecordPage() {
  return (
    <Suspense fallback={<div className="py-20 text-center font-mono text-xs text-muted">loading…</div>}>
      <RecordRoute />
    </Suspense>
  );
}
