using W = import "/workerd/workerd.capnp";
const config :W.Config = (
  cluster = (address = "127.0.0.1:0", stopTimeoutMs = 3000),
  services = [
    (name = "do-storage", disk = (writable = true, allowDotfiles = true)),
    (name = "docs-cache", cache = ()),
    (name = "base", worker = (
      compatibilityDate = "2026-12-01",
      modules = [(name = "base.js", esModule = "export default { fetch: (_, env) => new Response(env.NODE_ID) }")],
      bindings = [(name = "NODE_ID", fromEnvironment = "WORKERD_LAB_NODE")],
    )),
  ],
  sockets = [
    (name = "base", address = "127.0.0.1:0", http = (), service = "base"),
    (name = "smoke", address = "127.0.0.1:0", http = (), service = "lab-counter"),
    (name = "docs", address = "127.0.0.1:0", http = (), service = "oxlint-docs-assets"),
  ],
);
