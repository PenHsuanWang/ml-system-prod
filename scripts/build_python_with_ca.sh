#!/bin/sh
# Run a Python-image package install with an optional, ephemeral trust bundle.
set -eu

ca=/run/secrets/ml_build_ca
if [ -e "$ca" ]; then
    python -c 'import re, ssl, sys
from pathlib import Path

try:
    data = Path(sys.argv[1]).read_text(encoding="ascii")
    pattern = r"(?m)^-----BEGIN CERTIFICATE-----\r?\n[ \t\r\nA-Za-z0-9+/=]+^-----END CERTIFICATE-----\r?$"
    certificates = re.findall(pattern, data)
    if not certificates or re.sub(pattern, "", data).strip():
        raise ValueError
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    for certificate in certificates:
        context.load_verify_locations(cadata=certificate)
except (OSError, ValueError):
    sys.exit("ml_build_ca must be a PEM CA bundle")' "$ca"
    export PIP_CERT="$ca" SSL_CERT_FILE="$ca"
    if [ "$1" = apt-get ]; then
        shift
        set -- apt-get -o "Acquire::https::CaInfo=$ca" "$@"
    fi
fi
exec "$@"
