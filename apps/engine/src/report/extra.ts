// Report sections that live in their own files. Each one computes its rows with
// a pure function from @midas/core, so the web page can run the same function
// on its subscribed rows instead of repeating the definition.
import type { Section } from '../report';
import type { Conn } from '../stdb';
import { confirmSection, reflexSection } from './confirm';
import { execution, exits } from './execution';
import { funnel, gates } from './gates';
import { poolingSection, swarmCostSection } from './pooling';
import { evidenceSection } from './evidence';
import { trialsSection } from './trials';
import { restingSection } from './resting';
import { adaptiveBandSection } from './bands';
import { carryVerified, optionsImplied, violations } from './closers';
import { heldBidSection, premiumSection } from './premium';

export interface ExtraSection<R> {
  /** key in ReportData.extra */
  id: string;
  /** heading, saying in words when the numbers are hypothetical */
  title: string;
  build(conn: Conn, nowMs: number): Section<R>;
  /** text lines under the heading */
  render(section: Section<R>): string[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each section has its own row type
export const EXTRA_SECTIONS: ExtraSection<any>[] = [
  confirmSection,
  reflexSection,
  execution,
  exits,
  funnel,
  gates,
  poolingSection,
  swarmCostSection,
  evidenceSection,
  trialsSection,
  restingSection,
  adaptiveBandSection,
  carryVerified,
  violations,
  optionsImplied,
  premiumSection,
  heldBidSection,
];
