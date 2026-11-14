# The one local config. dev-local.sh overrides the socket addresses with -s and the storage
# directory with -d; every binding is read from the process environment, so the replication secret
# and the seal key never sit in a file. Outbound fetches may reach loopback, where the egress relay
# (ALETHIO_OUTBOUND_VIA) forwards to other deployments through the session proxy (docs/M4-P0.md row 12).
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .worker),
    (name = "do-disk", disk = (path = "data", writable = true)),
    (name = "outbound", network = (allow = ["public", "local"])),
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
  compatibilityFlags = ["nodejs_compat"],
  durableObjectNamespaces = [
    (className = "UserDO", uniqueKey = "control-plane-UserDO", enableSql = true),
    (className = "SessionDO", uniqueKey = "control-plane-SessionDO", enableSql = true),
    (className = "NodeDO", uniqueKey = "control-plane-NodeDO", enableSql = true),
    (className = "RegistryDO", uniqueKey = "control-plane-RegistryDO", enableSql = true),
    (className = "SwarmDO", uniqueKey = "control-plane-SwarmDO", enableSql = true),
    (className = "TaskBoardDO", uniqueKey = "control-plane-TaskBoardDO", enableSql = true),
    (className = "TopicDO", uniqueKey = "control-plane-TopicDO", enableSql = true),
    (className = "RepoDO", uniqueKey = "control-plane-RepoDO", enableSql = true),
  ],
  durableObjectStorage = (localDisk = "do-disk"),
  globalOutbound = "outbound",
  bindings = [
    (name = "USER", durableObjectNamespace = "UserDO"),
    (name = "SESSION", durableObjectNamespace = "SessionDO"),
    (name = "NODE", durableObjectNamespace = "NodeDO"),
    (name = "REGISTRY", durableObjectNamespace = "RegistryDO"),
    (name = "SWARM", durableObjectNamespace = "SwarmDO"),
    (name = "BOARD", durableObjectNamespace = "TaskBoardDO"),
    (name = "TOPIC", durableObjectNamespace = "TopicDO"),
    (name = "REPO", durableObjectNamespace = "RepoDO"),
    (name = "ALETHIO_ORIGINS", fromEnvironment = "ALETHIO_ORIGINS"),
    (name = "ALETHIO_BOOTSTRAP_CODES", fromEnvironment = "ALETHIO_BOOTSTRAP_CODES"),
    (name = "ALETHIO_LIVENESS_MS", fromEnvironment = "ALETHIO_LIVENESS_MS"),
    (name = "ALETHIO_CODE_TTL_MS", fromEnvironment = "ALETHIO_CODE_TTL_MS"),
    (name = "ALETHIO_BOOTSTRAP_TTL_MS", fromEnvironment = "ALETHIO_BOOTSTRAP_TTL_MS"),
    (name = "ALETHIO_CP_ID", fromEnvironment = "ALETHIO_CP_ID"),
    (name = "ALETHIO_CP_INDEX", fromEnvironment = "ALETHIO_CP_INDEX"),
    (name = "ALETHIO_CP_URL", fromEnvironment = "ALETHIO_CP_URL"),
    (name = "ALETHIO_REPL_SECRET", fromEnvironment = "ALETHIO_REPL_SECRET"),
    (name = "ALETHIO_SEAL_KEY", fromEnvironment = "ALETHIO_SEAL_KEY"),
    (name = "ALETHIO_WIPE_UNTIL", fromEnvironment = "ALETHIO_WIPE_UNTIL"),
    (name = "ALETHIO_FORCE_AFTER_MS", fromEnvironment = "ALETHIO_FORCE_AFTER_MS"),
    (name = "ALETHIO_REPL_TICK_MS", fromEnvironment = "ALETHIO_REPL_TICK_MS"),
    (name = "ALETHIO_OUTBOUND_VIA", fromEnvironment = "ALETHIO_OUTBOUND_VIA"),
    (name = "ALETHIO_PAIRING_EPOCH", fromEnvironment = "ALETHIO_PAIRING_EPOCH"),
    (name = "LOGINS_OFF", fromEnvironment = "LOGINS_OFF"),
    (name = "ALETHIO_SET_LOGIN_TIMEOUT_MS", fromEnvironment = "ALETHIO_SET_LOGIN_TIMEOUT_MS"),
  ],
);
