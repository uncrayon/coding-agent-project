# The one local config. dev-local.sh overrides the socket addresses with -s and the storage
# directory with -d; every binding is read from the process environment.
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .worker),
    (name = "do-disk", disk = (path = "data", writable = true)),
  ],
  sockets = [
    (name = "http", address = "127.0.0.1:8790", service = "main",
     http = (injectRequestHeaders = [(name = "x-alethio-listener", value = "loopback")])),
    (name = "lan", address = "127.0.0.1:0", service = "main",
     http = (injectRequestHeaders = [(name = "x-alethio-listener", value = "lan")])),
  ],
);

const worker :Workerd.Worker = (
  modules = [ (name = "worker.js", esModule = embed "dist/worker.js") ],
  compatibilityDate = "2026-10-01",
  durableObjectNamespaces = [
    (className = "UserDO", uniqueKey = "control-plane-UserDO", enableSql = true),
    (className = "SessionDO", uniqueKey = "control-plane-SessionDO", enableSql = true),
    (className = "NodeDO", uniqueKey = "control-plane-NodeDO", enableSql = true),
    (className = "RegistryDO", uniqueKey = "control-plane-RegistryDO", enableSql = true),
    (className = "SwarmDO", uniqueKey = "control-plane-SwarmDO", enableSql = true),
    (className = "TaskBoardDO", uniqueKey = "control-plane-TaskBoardDO", enableSql = true),
    (className = "TopicDO", uniqueKey = "control-plane-TopicDO", enableSql = true),
  ],
  durableObjectStorage = (localDisk = "do-disk"),
  bindings = [
    (name = "USER", durableObjectNamespace = "UserDO"),
    (name = "SESSION", durableObjectNamespace = "SessionDO"),
    (name = "NODE", durableObjectNamespace = "NodeDO"),
    (name = "REGISTRY", durableObjectNamespace = "RegistryDO"),
    (name = "SWARM", durableObjectNamespace = "SwarmDO"),
    (name = "BOARD", durableObjectNamespace = "TaskBoardDO"),
    (name = "TOPIC", durableObjectNamespace = "TopicDO"),
    (name = "ALETHIO_ORIGINS", fromEnvironment = "ALETHIO_ORIGINS"),
    (name = "ALETHIO_BOOTSTRAP_CODES", fromEnvironment = "ALETHIO_BOOTSTRAP_CODES"),
    (name = "ALETHIO_LIVENESS_MS", fromEnvironment = "ALETHIO_LIVENESS_MS"),
    (name = "ALETHIO_CODE_TTL_MS", fromEnvironment = "ALETHIO_CODE_TTL_MS"),
    (name = "ALETHIO_BOOTSTRAP_TTL_MS", fromEnvironment = "ALETHIO_BOOTSTRAP_TTL_MS"),
  ],
);
