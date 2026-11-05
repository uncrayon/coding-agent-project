S=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
RUN=$S/.run
WORKERD="$S/node_modules/workerd/bin/workerd"

start_workerd() {
  local name=$1 port=$2 indexer=$3 advertise=$4 blob=$5 keep=${6:-}
  local dir=$RUN/$name
  [ -n "$keep" ] || rm -rf "$dir"
  mkdir -p "$dir/data/do" "$dir/data/packs"
  sed "s#@ROOT@#$S#g; s#@DATA@#$dir/data#; s#@PORT@#$port#; s#@INDEXER@#$indexer#; s#@ADVERTISE@#$advertise#; s#@BLOB@#$blob#" \
    "$S/config.capnp.tmpl" > "$dir/config.capnp"
  "$WORKERD" serve "$dir/config.capnp" >> "$dir/workerd.log" 2>&1 &
  echo $! > "$dir/pid"
  for _ in $(seq 1 100); do
    curl -sf "http://127.0.0.1:$port/probe.git/_state" > /dev/null && return 0
    sleep 0.1
  done
  echo "workerd $name failed to start" >&2; cat "$dir/workerd.log" >&2; return 1
}

stop_workerd() {
  local pid; pid=$(cat "$RUN/$1/pid" 2>/dev/null) || return 0
  kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; rm -f "$RUN/$1/pid"
}

cpu_ticks() { awk '{print $14 + $15}' "/proc/$(cat "$RUN/$1/pid")/stat"; }
peak_rss_kb() { awk '/VmHWM/ {print $2}' "/proc/$(cat "$RUN/$1/pid")/status"; }
