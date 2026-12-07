#!/bin/sh
# Run a Python-image package install with an optional, ephemeral trust bundle.
set -eu

ca=/run/secrets/ml_build_ca
if [ -e "$ca" ]; then
    python -c 'import ssl, sys
try:
    ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT).load_verify_locations(cafile=sys.argv[1])
except (OSError, ValueError):
    sys.exit("ml_build_ca must be a PEM CA bundle")' "$ca"
    export PIP_CERT="$ca" SSL_CERT_FILE="$ca"
    if [ "$1" = apt-get ]; then
        shift
        set -- apt-get -o "Acquire::https::CaInfo=$ca" "$@"
    fi
fi
exec "$@"
