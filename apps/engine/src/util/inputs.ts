// The generated reducer types ask for every optional field by name, `undefined`
// included. This lets a caller leave out what it has nothing to say about; the
// reducer fills in the default.
type Optional<T> = { [K in keyof T]-?: undefined extends T[K] ? K : never }[keyof T];

export type Sparse<T> = Omit<T, Optional<T>> & Partial<Pick<T, Optional<T>>>;

export function input<T>(row: Sparse<T>): T {
  return row as T;
}
