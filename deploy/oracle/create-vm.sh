#!/usr/bin/env bash
# Create the FedHealth server on Oracle Cloud from Cloud Shell (OCI CLI is
# already signed in there). Always Free only: one VM.Standard.A1.Flex with
# 4 OCPUs / 24 GB and a 100 GB boot volume, plus a VCN with a public subnet
# that admits SSH (22) and HTTP/HTTPS (80/443).
#
#   bash create-vm.sh "ssh-ed25519 AAAA... fedhealth-oracle"
#
# Safe to re-run: existing pieces (found by name) are reused. When Oracle has
# no free ARM capacity ("Out of host capacity") it retries every 60 s across
# all availability domains until it succeeds; leave Cloud Shell open.
set -euo pipefail
PUBKEY=${1:?pass the SSH public key as the first argument}
C=${OCI_TENANCY:?run this in OCI Cloud Shell}
NAME=fedhealth
q() { oci "$@" 2>/dev/null; }

vcn=$(q network vcn list -c "$C" --display-name $NAME-vcn --query 'data[0].id' --raw-output || true)
if [[ -z "$vcn" || "$vcn" == null ]]; then
  vcn=$(oci network vcn create -c "$C" --cidr-blocks '["10.0.0.0/16"]' --display-name $NAME-vcn \
        --dns-label $NAME --wait-for-state AVAILABLE --query data.id --raw-output)
fi
echo "VCN $vcn"
igw=$(q network internet-gateway list -c "$C" --vcn-id "$vcn" --query 'data[0].id' --raw-output || true)
if [[ -z "$igw" || "$igw" == null ]]; then
  igw=$(oci network internet-gateway create -c "$C" --vcn-id "$vcn" --is-enabled true \
        --display-name $NAME-igw --wait-for-state AVAILABLE --query data.id --raw-output)
fi
rt=$(oci network vcn get --vcn-id "$vcn" --query 'data."default-route-table-id"' --raw-output)
oci network route-table update --rt-id "$rt" --force \
  --route-rules "[{\"destination\":\"0.0.0.0/0\",\"destinationType\":\"CIDR_BLOCK\",\"networkEntityId\":\"$igw\"}]" >/dev/null
sl=$(oci network vcn get --vcn-id "$vcn" --query 'data."default-security-list-id"' --raw-output)
rule() { echo "{\"source\":\"0.0.0.0/0\",\"protocol\":\"6\",\"isStateless\":false,\"tcpOptions\":{\"destinationPortRange\":{\"min\":$1,\"max\":$1}}}"; }
oci network security-list update --security-list-id "$sl" --force \
  --ingress-security-rules "[$(rule 22),$(rule 80),$(rule 443),{\"source\":\"0.0.0.0/0\",\"protocol\":\"1\",\"isStateless\":false,\"icmpOptions\":{\"type\":3,\"code\":4}}]" \
  --egress-security-rules '[{"destination":"0.0.0.0/0","protocol":"all","isStateless":false}]' >/dev/null
subnet=$(q network subnet list -c "$C" --vcn-id "$vcn" --query 'data[0].id' --raw-output || true)
if [[ -z "$subnet" || "$subnet" == null ]]; then
  subnet=$(oci network subnet create -c "$C" --vcn-id "$vcn" --cidr-block 10.0.0.0/24 \
           --display-name $NAME-subnet --dns-label pub --wait-for-state AVAILABLE --query data.id --raw-output)
fi
echo "subnet $subnet (ports 22, 80, 443 open)"

img=$(oci compute image list -c "$C" --operating-system "Canonical Ubuntu" --operating-system-version "24.04" \
      --shape VM.Standard.A1.Flex --sort-by TIMECREATED --sort-order DESC --query 'data[0].id' --raw-output)
echo "image $img"
echo "$PUBKEY" > /tmp/$NAME.pub

inst=$(q compute instance list -c "$C" --display-name $NAME-server --lifecycle-state RUNNING --query 'data[0].id' --raw-output || true)
mapfile -t ads < <(oci iam availability-domain list -c "$C" --query 'data[].name' --raw-output | tr -d '[]", ' | grep .)
try=0
while [[ -z "$inst" || "$inst" == null ]]; do
  for ad in "${ads[@]}"; do
    try=$((try + 1)); echo "attempt $try in $ad"
    if out=$(oci compute instance launch -c "$C" --availability-domain "$ad" --display-name $NAME-server \
          --shape VM.Standard.A1.Flex --shape-config '{"ocpus":4,"memoryInGBs":24}' --image-id "$img" \
          --subnet-id "$subnet" --assign-public-ip true --boot-volume-size-in-gbs 100 \
          --ssh-authorized-keys-file /tmp/$NAME.pub --wait-for-state RUNNING --query data.id --raw-output 2>&1); then
      inst=$(echo "$out" | grep -o 'ocid1.instance[^"]*' | head -1); break
    fi
    echo "$out" | grep -qi 'capacity' || { echo "$out"; exit 1; }
    echo "  no free ARM capacity yet"
  done
  [[ -n "$inst" && "$inst" != null ]] || sleep 60
done
ip=$(oci compute instance list-vnics --instance-id "$inst" --query 'data[0]."public-ip"' --raw-output)
echo
echo "READY  instance $inst"
echo "PUBLIC_IP=$ip"
