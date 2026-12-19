export interface BucketItem {
  id: string;
  text: string;
  source: "drag" | "clipboard" | "selection" | "manual";
  createdAt: string;
}

export const BUCKET_STORAGE_KEY = "relay.toolbox.bucket";
export const RELAY_BUCKET_MIME = "application/x-relay-bucket";
const MAX_BUCKET_ITEMS = 50;

export function loadBucketItems(): BucketItem[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(BUCKET_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is BucketItem =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as BucketItem).id === "string" &&
        typeof (item as BucketItem).text === "string" &&
        (item as BucketItem).text.trim().length > 0 &&
        typeof (item as BucketItem).createdAt === "string",
    );
  } catch {
    return [];
  }
}

export function saveBucketItems(items: BucketItem[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(BUCKET_STORAGE_KEY, JSON.stringify(items));
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

function createBucketId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `bkt-${crypto.randomUUID()}`;
  }
  return `bkt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function addBucketItem(
  items: BucketItem[],
  rawText: string,
  source: BucketItem["source"] = "drag",
): BucketItem[] {
  const text = rawText.trim();
  if (!text) return items;
  const deduped = items.filter((item) => item.text !== text);
  const next: BucketItem = {
    id: createBucketId(),
    text,
    source,
    createdAt: new Date().toISOString(),
  };
  return [next, ...deduped].slice(0, MAX_BUCKET_ITEMS);
}

export function removeBucketItem(
  items: BucketItem[],
  id: string,
): BucketItem[] {
  return items.filter((item) => item.id !== id);
}

export function extractDroppedText(dataTransfer: DataTransfer | null): string {
  if (!dataTransfer) return "";
  return (
    dataTransfer.getData(RELAY_BUCKET_MIME) ||
    dataTransfer.getData("text/plain") ||
    ""
  );
}

export function appendDroppedText(
  existing: string,
  dropped: string,
  options?: { singleLine?: boolean },
): string {
  const cleaned = options?.singleLine
    ? dropped.replace(/\r?\n+/g, " ").trim()
    : dropped.trim();
  if (!cleaned) return existing;
  if (!existing.trim()) return cleaned;
  const separator = options?.singleLine
    ? existing.endsWith(" ")
      ? ""
      : " "
    : existing.endsWith("\n") || existing.endsWith(" ")
      ? ""
      : "\n";
  return `${existing}${separator}${cleaned}`;
}
