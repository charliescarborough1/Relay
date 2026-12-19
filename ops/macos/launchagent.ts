import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isLoopbackHost } from "./preflight.ts";

export interface LaunchAgentConfig {
  label?: string;
  nodePath: string;
  entryPath: string;
  workingDirectory: string;
  appSupportDir: string;
  logDir: string;
  host?: string;
  port?: number;
  binaryDirs?: readonly string[];
}

const TEMPLATE_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "com.relay.local.plist.template",
);

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function assertAbsolute(name: string, value: string): string {
  if (!isAbsolute(value)) {
    throw new Error(`${name} must be an absolute path: ${value}`);
  }
  return value;
}

/**
 * Renders a per-user launchd plist from `com.relay.local.plist.template`
 * with explicit absolute paths and loopback-only binding.
 */
export function generateLaunchAgentPlist(config: LaunchAgentConfig): string {
  const label = config.label ?? "com.relay.local";
  const host = config.host ?? "127.0.0.1";
  const port = config.port ?? 4173;

  if (!isLoopbackHost(host)) {
    throw new Error(
      `Refusing non-loopback host '${host}' in LaunchAgent plist`,
    );
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${port}`);
  }

  const nodePath = assertAbsolute("nodePath", config.nodePath);
  const entryPath = assertAbsolute("entryPath", config.entryPath);
  const workingDirectory = assertAbsolute(
    "workingDirectory",
    config.workingDirectory,
  );
  const appSupportDir = assertAbsolute("appSupportDir", config.appSupportDir);
  const logDir = assertAbsolute("logDir", config.logDir);

  const pathDirs = [
    dirname(nodePath),
    ...(config.binaryDirs ?? []),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ];
  const pathEnv = [...new Set(pathDirs.filter((d) => isAbsolute(d)))].join(":");

  const template = readFileSync(TEMPLATE_PATH, "utf8");
  return template
    .replaceAll("__LABEL__", escapeXml(label))
    .replaceAll("__NODE_PATH__", escapeXml(nodePath))
    .replaceAll("__ENTRY_PATH__", escapeXml(entryPath))
    .replaceAll("__WORKING_DIRECTORY__", escapeXml(workingDirectory))
    .replaceAll("__APP_SUPPORT_DIR__", escapeXml(appSupportDir))
    .replaceAll("__LOG_DIR__", escapeXml(logDir))
    .replaceAll("__PATH_ENV__", escapeXml(pathEnv))
    .replaceAll("__HOST__", escapeXml(host))
    .replaceAll("__PORT__", String(port));
}
