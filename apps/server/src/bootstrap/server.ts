import Fastify from "fastify";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { registry } from "./registry.ts";

function resolveWebDist(web: string): string {
  if (existsSync(web)) return web;
  const here = dirname(fileURLToPath(import.meta.url));
  for (const rel of ["../../../..", "../../../../.."]) {
    const candidate = join(here, rel, web);
    if (existsSync(candidate)) return candidate;
  }
  return web;
}

export async function createServer(
  web = "apps/web/dist",
  routes = registry.routes,
) {
  const webRoot = resolveWebDist(web);
  const app = Fastify();
  app.get("/", async (_, reply) =>
    reply.type("text/html").send(await readFile(join(webRoot, "index.html"))),
  );
  for (const file of await readdir(join(webRoot, "assets"))) {
    const mime = file.endsWith(".js")
      ? "text/javascript"
      : file.endsWith(".css")
        ? "text/css"
        : null;
    if (mime)
      app.get("/assets/" + file, async (_, reply) =>
        reply.type(mime).send(await readFile(join(webRoot, "assets", file))),
      );
  }
  for (const register of Object.values(routes)) await register(app);
  return app;
}
