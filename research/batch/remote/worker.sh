#!/usr/bin/env bash
# One worker of `research/batch.ts --remote claude-cloud`, run inside a cloud session:
# sets the VM up, runs its share of the batch, and sends the out folder back.
# Usage: worker.sh NAME UPLOAD_URL COMMIT BATCH_ARGS...
set -uo pipefail

name=$1 upload=$2 commit=$3
shift 3
cd "$(dirname "${BASH_SOURCE[0]}")/../../.." || exit 1
out=runs/remote/$name
mkdir -p "$out"

IMAGE=am1n3e/webarena-verified-shopping_admin

start_docker() {
  docker info >/dev/null 2>&1 && return
  nohup dockerd >/tmp/dockerd.log 2>&1 &
  for _ in $(seq 60); do
    docker info >/dev/null 2>&1 && return
    sleep 1
  done
  echo "dockerd did not start" && return 1
}

# The cloud VM boots with ipv6.disable=1, so nginx in the image cannot bind [::]:80. Only those lines are removed.
build_image() {
  docker pull -q "$IMAGE:latest"
  local dir
  dir=$(mktemp -d)
  printf 'FROM %s\nRUN sed -i -E %s /etc/nginx/conf.d/default.conf /etc/nginx/http.d/default.conf\n' \
    "$IMAGE:latest" "'/^[[:space:]]*listen[[:space:]]+\\[::\\]:80[ ;]/d'" >"$dir/Dockerfile"
  docker build -q -t "$IMAGE:latest" "$dir"
}

use_node24() {
  [[ $(node -v 2>/dev/null) == v24.* ]] && return
  local base=https://nodejs.org/dist/latest-v24.x dir file
  dir=$(mktemp -d)
  curl -fsS "$base/SHASUMS256.txt" -o "$dir/SHASUMS256.txt"
  file=$(awk '/linux-x64.tar.xz/{print $2}' "$dir/SHASUMS256.txt")
  curl -fsS "$base/$file" -o "$dir/$file"
  (cd "$dir" && grep " $file\$" SHASUMS256.txt | sha256sum -c -)
  tar -xJf "$dir/$file" -C "$dir"
  export PATH="$dir/${file%.tar.xz}/bin:$PATH"
}

main() {
  set -e
  [[ $(git rev-parse HEAD) == "$commit" ]] || { echo "HEAD is $(git rev-parse HEAD), not $commit" && return 1; }
  [[ -n ${TYPESAFE_API_KEY:-} ]] || { echo "TYPESAFE_API_KEY is not set in the cloud environment" && return 1; }
  start_docker
  build_image
  use_node24
  npm ci
  uvx webarena-verified dataset-get --output state/webarena/webarena-verified.json
  node research/batch.ts "$@" --out "$out"
}

(main "$@") >"$out/worker.log" 2>&1
status=$?
echo "$status" >"$out/worker.status"
tail -n 20 "$out/worker.log"

# Homes hold browser profiles and site memory, which the merged report does not read.
tar -czf "/tmp/$name.tar.gz" -C "$out" --exclude=./homes .
curl -sS --fail --retry 3 -T "/tmp/$name.tar.gz" "$upload/$name.tar.gz" || exit 1
echo "UPLOADED $name exit=$status"
