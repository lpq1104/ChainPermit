#!/usr/bin/env bash
# Explicitly destructive. Preserve organization identities and CA state.
. "$(dirname "$0")/lib.sh"
require_docker
[ "${1:-}" = "--execute" ] || die "Use --execute only after approving a development ledger reset"
REPO_ROOT="$(cd "$ROOT/.." && pwd)"
IDENTIFIER="${2:?backup identifier required}"
[[ "$IDENTIFIER" =~ ^[A-Za-z0-9_-]+$ ]] || die "Invalid backup identifier"
BACKUP="$REPO_ROOT/artifacts/private/development-reset-$IDENTIFIER"
case "$BACKUP" in "$REPO_ROOT"/artifacts/private/development-reset-*) ;; *) die "Invalid backup path" ;; esac
mkdir -p "$BACKUP"
[ ! -e "$BACKUP/backup-complete.txt" ] || die "Backup already exists; choose a fresh identifier"
test -f "$ROOT/channel-artifacts/chainpermit_1.1.tar.gz"
test -f "$ROOT/channel-artifacts/cpnetcheck_1.0.tar.gz"
volumes=(chainpermit_orderer-data chainpermit_peer0-orgp-data chainpermit_peer0-orgs-data chainpermit_peer0-orga-data)
for volume in "${volumes[@]}"; do docker volume inspect "$volume" >/dev/null; done
dc stop orderer.example.com peer0.orgp.example.com peer0.orgs.example.com peer0.orga.example.com
tar -czf "$BACKUP/network-files.tgz" -C "$ROOT" organizations channel-artifacts connections
tar -tzf "$BACKUP/network-files.tgz" >/dev/null
for volume in "${volumes[@]}"; do
  docker run --rm --network none --entrypoint sh -v "$volume:/source:ro" -v "$BACKUP:/backup" \
    "hyperledger/fabric-nodeenv:${NODEENV_VERSION}" -c "tar -czf /backup/$volume.tgz -C /source . && tar -tzf /backup/$volume.tgz >/dev/null"
done
sha256sum "$BACKUP"/*.tgz > "$BACKUP/SHA256SUMS"
printf 'Backup complete\n' > "$BACKUP/backup-complete.txt"
dc rm -f orderer.example.com peer0.orgp.example.com peer0.orgs.example.com peer0.orga.example.com
while IFS= read -r container; do
  [ -z "$container" ] || docker rm -f "$container"
done < <(docker ps -a --format '{{.Names}}' | grep -E '^dev-peer0\.(orgp|orgs|orga)\.example\.com-' || true)
for volume in "${volumes[@]}"; do docker volume rm "$volume"; done
dc up -d
bash "$ROOT/scripts/50-create-channel.sh"
deploy_saved() {
  local name=$1 version=$2
  local file="/work/channel-artifacts/${name}_${version}.tar.gz"
  local package
  package=$(dc exec -T cli peer lifecycle chaincode calculatepackageid "$file" | tr -d '\r')
  for org in "${PEER_ORGS[@]}"; do
    peer_as "$org" lifecycle chaincode install "$file"
    peer_as "$org" lifecycle chaincode approveformyorg -o orderer.example.com:7050 --tls --cafile "$(orderer_ca)" \
      --channelID "$CHANNEL_NAME" --name "$name" --version "$version" --package-id "$package" \
      --sequence 1 --signature-policy "AND('OrgPMSP.peer','OrgSMSP.peer')"
  done
  peer_as orgp lifecycle chaincode commit -o orderer.example.com:7050 --tls --cafile "$(orderer_ca)" \
    --channelID "$CHANNEL_NAME" --name "$name" --version "$version" --sequence 1 \
    --signature-policy "AND('OrgPMSP.peer','OrgSMSP.peer')" \
    --peerAddresses "$(peer_endpoint orgp)" --tlsRootCertFiles "$(peer_tls_root orgp)" \
    --peerAddresses "$(peer_endpoint orgs)" --tlsRootCertFiles "$(peer_tls_root orgs)"
}
deploy_saved cpnetcheck 1.0
deploy_saved chainpermit 1.1
bash "$ROOT/scripts/98-repair.sh"
printf 'Ledger reset complete\n' > "$BACKUP/reset-complete.txt"
log "Development ledger reset complete. Backup at $BACKUP"
