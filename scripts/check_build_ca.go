// Validate the optional BuildKit CA before Alpine has any package tools.
package main

import (
	"bytes"
	"crypto/x509"
	"encoding/pem"
	"fmt"
	"os"
	"regexp"
)

// Match one certificate at a time so pem.Decode cannot skip malformed input
// and silently accept a later, well-formed certificate.
var certificatePEM = regexp.MustCompile(`(?m)^-----BEGIN CERTIFICATE-----\r?\n[ \t\r\nA-Za-z0-9+/=]+^-----END CERTIFICATE-----\r?$`)

func validBundle(data []byte) bool {
	end := 0
	for _, match := range certificatePEM.FindAllIndex(data, -1) {
		if len(bytes.TrimSpace(data[end:match[0]])) != 0 {
			return false
		}
		block, _ := pem.Decode(data[match[0]:match[1]])
		if block == nil {
			return false
		}
		if _, err := x509.ParseCertificate(block.Bytes); err != nil {
			return false
		}
		end = match[1]
	}
	return end > 0 && len(bytes.TrimSpace(data[end:])) == 0
}

func main() {
	if len(os.Args) == 2 {
		if data, err := os.ReadFile(os.Args[1]); err == nil && validBundle(data) {
			return
		}
	}
	fmt.Fprintln(os.Stderr, "ml_build_ca must be a PEM CA bundle")
	os.Exit(1)
}
