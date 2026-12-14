import { request as httpRequest } from "node:http";
import { createServer } from "node:http";

const host = process.env.HOST ?? "0.0.0.0";
const port = Number(process.env.PORT ?? 9000);
const upstreamHost = process.env.ARITHMOS_RPC_UPSTREAM_HOST ?? "127.0.0.1";
const upstreamPort = Number(process.env.ARITHMOS_RPC_UPSTREAM_PORT ?? 8099);

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("Invalid public RPC proxy port.");
}
if (!Number.isInteger(upstreamPort) || upstreamPort < 1 || upstreamPort > 65535) {
  throw new Error("Invalid local RPC gateway port.");
}

const server = createServer((req, res) => {
  const upstream = httpRequest({
    host: upstreamHost,
    port: upstreamPort,
    path: req.url ?? "/",
    method: req.method,
    headers: {
      ...(req.headers["content-type"] ? { "content-type": req.headers["content-type"] } : {}),
      ...(req.headers["content-length"] ? { "content-length": req.headers["content-length"] } : {}),
      ...(req.headers.origin ? { origin: req.headers.origin } : {}),
    },
    timeout: 20_000,
  }, (upstreamRes) => {
    res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
    upstreamRes.pipe(res);
  });

  upstream.once("timeout", () => upstream.destroy(new Error("upstream timeout")));
  upstream.once("error", () => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(503, {
      "cache-control": "no-store",
      "content-type": "application/json; charset=utf-8",
    });
    res.end(JSON.stringify({ error: "Arithmos RPC gateway unavailable" }));
  });
  req.pipe(upstream);
});

server.headersTimeout = 10_000;
server.requestTimeout = 30_000;
server.keepAliveTimeout = 5_000;
server.listen(port, host, () => {
  process.stdout.write(`Arithmos RPC preview route listening on ${host}:${port}.\n`);
});
