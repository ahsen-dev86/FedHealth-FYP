#!/usr/bin/env sh
# Start this lab's FedHealth node (Linux/macOS). Needs Docker and a .env (see README.md).
set -e
cd "$(dirname "$0")"
if [ ! -f .env ]; then
  echo "Missing .env. Copy .env.example to .env and paste the two lines from FedHealth's Lab Node page."
  exit 1
fi
mkdir -p keys data
# A lab kit ships the image as fedhealth-lab-node.tar: load it once.
if [ -f fedhealth-lab-node.tar ] && ! docker image inspect fedhealth-lab-node:local >/dev/null 2>&1; then
  docker load -i fedhealth-lab-node.tar
fi
docker compose up -d --build
echo "Waiting for the node to reach FedHealth..."
i=0
status=starting
while [ $i -lt 30 ]; do
  status=$(docker inspect --format '{{.State.Health.Status}}' "$(docker compose ps -q node)" 2>/dev/null || echo missing)
  [ "$status" = healthy ] && break
  i=$((i + 1)); sleep 3
done
echo "$status"
docker compose logs --tail 5 node
[ "$status" = healthy ] && echo "Open FedHealth's Lab Node page: it now shows this node live."
