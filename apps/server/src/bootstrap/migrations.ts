export type Migration = {
  version: number;
  up: (execute: (sql: string) => void) => void;
};
export function ordered(entries: readonly Migration[]) {
  const sorted = [...entries].sort((a, b) => a.version - b.version);
  if (sorted.some((item, i) => item.version !== i + 1))
    throw Error("Expected unique consecutive migration versions from 1");
  return sorted;
}
