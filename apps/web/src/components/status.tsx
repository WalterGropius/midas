import type { DecisionState } from '@/lib/decisions';
import { cx } from './ui';

// Status colors are reserved for state and always ship with an icon + label.
const SESSION: Record<string, { cls: string; icon: string; label: string }> = {
  running: { cls: 'text-good border-good/40', icon: '●', label: 'running' },
  paused: { cls: 'text-warn border-warn/40', icon: '❚❚', label: 'paused' },
  stopped: { cls: 'text-muted border-line-strong', icon: '■', label: 'stopped' },
  killed: { cls: 'text-crit border-crit/50', icon: '✕', label: 'killed' },
  pending_approval: { cls: 'text-serious border-serious/40', icon: '◷', label: 'awaiting approval' },
  archived: { cls: 'text-muted border-line', icon: '▣', label: 'archived' },
};

export function SessionStatusBadge({ status, title }: { status: string; title?: string }) {
  const s = SESSION[status] ?? { cls: 'text-ink-2 border-line', icon: '•', label: status };
  return (
    <span
      title={title}
      className={cx('inline-flex items-center gap-1 rounded border px-1.5 py-px font-mono text-[10.5px] uppercase tracking-wide', s.cls)}
    >
      <span aria-hidden className="text-[9px]">
        {s.icon}
      </span>
      {s.label}
    </span>
  );
}

export function ModeBadge({ mode }: { mode: string }) {
  const live = mode === 'live';
  return (
    <span
      className={cx(
        'inline-flex items-center gap-1 rounded border px-1.5 py-px font-mono text-[10.5px] uppercase tracking-wide',
        live ? 'border-serious/60 text-serious' : 'border-line text-ink-2'
      )}
      title={live ? 'Real money on Polymarket' : 'Simulated fills, no money at risk'}
    >
      <span aria-hidden>{live ? '$' : '◌'}</span>
      {live ? 'live' : 'paper'}
    </span>
  );
}

// The label stays in the text colour: at this size a status colour alone is hard to read.
const DECISION: Record<DecisionState, { icon: string; color: string; border: string; label: string; title: string }> = {
  approved: { icon: '✓', color: 'text-good', border: 'border-good/50', label: 'approved', title: 'Passed every gate' },
  skip: { icon: '✕', color: 'text-muted', border: 'border-line-strong', label: 'skip', title: 'A rule said no. Final.' },
  wait: { icon: '◷', color: 'text-warn', border: 'border-warn/50', label: 'wait', title: 'A condition that may pass, such as a wide spread' },
  blocked: { icon: '▲', color: 'text-serious', border: 'border-serious/50', label: 'blocked', title: 'Data was missing or too old to decide on' },
  rejected: { icon: '✕', color: 'text-muted', border: 'border-dashed border-line-strong', label: 'rejected', title: 'Refused before statuses were recorded' },
};

export function DecisionBadge({ state }: { state: DecisionState }) {
  const s = DECISION[state];
  return (
    <span title={s.title} className={cx('inline-flex items-center gap-1 rounded border px-1.5 py-px font-mono text-[10.5px] uppercase tracking-wide text-ink', s.border)}>
      <span aria-hidden className={cx('text-[9px]', s.color)}>
        {s.icon}
      </span>
      {s.label}
    </span>
  );
}

const LEVEL: Record<string, string> = {
  debug: 'text-muted',
  info: 'text-ink-2',
  warn: 'text-warn',
  error: 'text-crit',
};

export function LevelTag({ level }: { level: string }) {
  const icon = level === 'error' ? '✕' : level === 'warn' ? '▲' : '·';
  return (
    <span className={cx('inline-flex w-12 shrink-0 items-center gap-1 font-mono text-[10.5px] uppercase', LEVEL[level] ?? 'text-ink-2')}>
      <span aria-hidden>{icon}</span>
      {level}
    </span>
  );
}

const TASK: Record<string, string> = {
  blocked: 'text-muted',
  pending: 'text-ink-2',
  running: 'text-ink',
  done: 'text-good',
  failed: 'text-crit',
  cancelled: 'text-muted',
};

export function TaskStatus({ status }: { status: string }) {
  return <span className={cx('font-mono text-[11px] uppercase', TASK[status] ?? 'text-ink-2')}>{status}</span>;
}
