import { mkdir, copyFile, readdir } from "node:fs/promises";
const src = "apps/server/migrations";
const dest = "dist/apps/server/migrations";
await mkdir(dest, { recursive: true });
for (const file of await readdir(src)) {
  if (file.endsWith(".sql"))
    await copyFile(src + "/" + file, dest + "/" + file);
}
