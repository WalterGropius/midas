export const TRADES_CACHE_SEC: number;
export const TRADES_MAX_LIMIT: number;
export function tradesLimit(runStartMs: number): number;
export function tradesUrl(condition: string, cursor: string, runStartMs: number, base?: string): string;
