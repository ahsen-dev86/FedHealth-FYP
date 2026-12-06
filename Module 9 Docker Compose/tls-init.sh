#!/bin/sh
# FedHealth website container: make sure nginx has an HTTPS certificate.
#
# If /etc/nginx/certs holds server.crt and server.key (for example a real
# certificate for your domain), they are used as they are. Otherwise this makes
# a private certificate authority (ca.crt) and a server certificate signed by it,
# valid for localhost, 127.0.0.1, host.docker.internal and every name or IP in
# TLS_HOSTNAMES (comma-separated). Labs whose nodes talk to this server put
# ca.crt in their node's keys folder (FEDHEALTH_CA_CERT=/keys/ca.crt).
# To change the names later: delete server.crt and server.key, then restart.
# Both certificates carry the extensions strict X.509 checking requires
# (key usage, key identifiers), e.g. Python 3.13+ VERIFY_X509_STRICT.
set -eu
DIR=/etc/nginx/certs
mkdir -p "$DIR"
if [ -s "$DIR/server.crt" ] && [ -s "$DIR/server.key" ]; then
  echo "fedhealth-tls: using the existing certificate in $DIR"
  exit 0
fi
umask 077
if [ ! -s "$DIR/ca.key" ] || [ ! -s "$DIR/ca.crt" ]; then
  openssl req -x509 -newkey rsa:3072 -sha256 -days 3650 -nodes \
    -subj "/CN=FedHealth private CA" -keyout "$DIR/ca.key" -out "$DIR/ca.crt" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
    -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -addext "subjectKeyIdentifier=hash" 2>/dev/null
fi
SAN="DNS:localhost,DNS:host.docker.internal,IP:127.0.0.1"
for name in $(echo "${TLS_HOSTNAMES:-}" | tr ',' ' '); do
  if echo "$name" | grep -Eq '^[0-9]+(\.[0-9]+){3}$'; then SAN="$SAN,IP:$name"; else SAN="$SAN,DNS:$name"; fi
done
openssl req -newkey rsa:2048 -nodes -subj "/CN=FedHealth" -keyout "$DIR/server.key" -out "$DIR/server.csr" 2>/dev/null
cat > "$DIR/server.ext" <<EOF
subjectAltName=$SAN
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid
EOF
openssl x509 -req -sha256 -days 825 -in "$DIR/server.csr" -CA "$DIR/ca.crt" -CAkey "$DIR/ca.key" \
  -CAcreateserial -extfile "$DIR/server.ext" -out "$DIR/server.crt" 2>/dev/null
rm -f "$DIR/server.csr" "$DIR/server.ext"
chmod 644 "$DIR/ca.crt" "$DIR/server.crt"
echo "fedhealth-tls: made a certificate for $SAN (give labs $DIR/ca.crt)"
