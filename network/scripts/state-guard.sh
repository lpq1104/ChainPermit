# Sourced after lib.sh. Refuse accidental re-enrollment of an existing network.
require_fresh_network() {
  local target containers volumes
  for target in organizations channel-artifacts data; do
    if [ -d "$ROOT/$target" ] && [ -n "$(ls -A "$ROOT/$target")" ]; then
      die "Existing network state: $target. Preserve data, or explicitly request --reset after backup."
    fi
  done
  containers=$(docker ps -aq --filter label=com.docker.compose.project=chainpermit) || die "Cannot inspect containers"
  volumes=$(docker volume ls -q --filter label=com.docker.compose.project=chainpermit) || die "Cannot inspect volumes"
  [ -z "$containers$volumes" ] || die "Existing ChainPermit containers/volumes; explicit --reset required."
}
