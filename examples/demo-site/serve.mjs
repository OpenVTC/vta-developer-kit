// A tiny static server for the demo: this directory at /, the interface package's build at /kit/.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const kit = join(here, "..", "..", "packages", "interface", "dist", "src");
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };

export function serve(port = Number(process.env.PORT ?? 8080)) {
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const [root, rel] = path.startsWith("/kit/") ? [kit, path.slice(5)] : [here, path === "/" ? "index.html" : path.slice(1)];
    const file = normalize(join(root, rel));
    if (!file.startsWith(root) || rel.startsWith("test")) return void res.writeHead(404).end("not found");
    try {
      const body = await readFile(file);
      res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" }).end(body);
    } catch {
      res.writeHead(404).end("not found");
    }
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const s = await serve();
  console.log(`demo on http://127.0.0.1:${s.address().port}/`);
}
