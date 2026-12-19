export { readGitMetadata, type GitMetadata, type GitRepoKind } from "./git.ts";
export {
  DEFAULT_IGNORED_DIRS,
  scanRootsAsync,
  type DiscoveredCandidate,
  type ScanOptions,
  type ScanReport,
} from "./scanner.ts";
export { createDiscoveryHandlers, validateRelinkSource } from "./service.ts";
