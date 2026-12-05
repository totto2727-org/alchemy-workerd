using W = import "/workerd/workerd.capnp";
const deployment :W.Config = (
  services = [(name = "lab-counter", worker = (
    compatibilityDate = "2026-12-01",
    modules = [(name = "counter.js", esModule = embed "counter.js")],
    bindings = [
      (name = "COUNTER", durableObjectNamespace = "Counter"),
      (name = "REVISION", text = embed "revision.txt"),
    ],
    durableObjectNamespaces = [(className = "Counter", uniqueKey = "lab-counter-v1", enableSql = true)],
    durableObjectStorage = (localDisk = "do-storage"),
  ))],
);
