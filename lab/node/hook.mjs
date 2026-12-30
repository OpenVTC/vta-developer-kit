// Preload (node --import): the lab's names are reached through the front on this host. A TLS connection to
// *.hcplab.test:443 is made to 127.0.0.1:$FRONT_PORT (the rootless Docker here cannot publish port 443) with the SNI and the
// certificate name kept. Everything else is untouched. The front's CA comes in through NODE_EXTRA_CA_CERTS (lab/run.sh).
import tls from "node:tls";

const SUFFIX = ".hcplab.test";
const PORT = Number(process.env.FRONT_PORT ?? 18443);
const orig = tls.connect;
tls.connect = function (...args) {
  const o = args.find((a) => a && typeof a === "object");
  const host = o?.servername || o?.host;
  if (o && typeof host === "string" && host.endsWith(SUFFIX)) {
    const patched = { ...o, servername: host, host: "127.0.0.1", port: PORT };
    args[args.indexOf(o)] = patched;
  }
  return orig.apply(this, args);
};
