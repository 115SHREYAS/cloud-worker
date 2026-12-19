#!/bin/sh
# Executed as root in a fresh E2B VM, outside the checkout. The base image
# provides Node 20. Keep a private Node runtime for the SDK's node:sqlite.
set -eu
umask 022
test "$(uname -m)" = x86_64
if ! command -v bwrap >/dev/null; then
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends bubblewrap
fi
mkdir -p /opt/cloud-worker-grok
cd /opt/cloud-worker-grok
install -d -m 700 -o user -g user /var/lib/cloud-worker-grok

# Exact npm tarballs + registry SHA-512 digests. Do not run install scripts or
# consult an npm configuration / package manager supplied by the repository.
archive=$(mktemp)
trap 'rm -f "$archive"' EXIT
install_package() {
  name=$1
  version=$2
  url="https://registry.npmjs.org/$name/-/${name##*/}-$version.tgz"
  curl -fsS --connect-timeout 10 --max-time 90 --retry 2 -o "$archive" "$url"
  test "$(openssl dgst -sha512 -binary "$archive" | base64 -w0)" = "$3"
  mkdir -p "node_modules/$name"
  tar -xzf "$archive" -C "node_modules/$name" --strip-components=1 --no-same-owner
}
install_package node-linux-x64 24.24.0 'xYN4A7XAcYxmqIBttSk7fqc+bJzsZoID7vOkRt0Q15P21Sjc9NdoOQWk94YYs8LQNaCUhN7P0Kz0quC7Q6+/TA=='
install_package @cursor/sdk 1.6.1 'O89phXQoxJYW1r+l/r9lvw00HrrUL0GQ3o4v2C29CchZxZ+zgyK7XC3iYGp0Y1+sd0xy3syqOxWK/7mOLnuEVA=='
install_package @cursor/sdk-linux-x64 1.6.1 'NoWHr6tfBpay3IxZ8NCD12Mr5I0uGZhBCSHUxXKOWegpZwbmCma1rei8KrvFPsUySQMqFB1UfXWow9pJ9OWvLQ=='
install_package @statsig/js-client 3.31.0 'LFa5E0LjT6sTfZv3sNGoyRLSZ1078+agdgOA+Vm1ecjG+KbSOfBLTW7hMwimrJ29slRwbYDzbtKaPJo/R37N2g=='
install_package @statsig/client-core 3.31.0 'SuxQD6TmVszPG7FoMKwTk/uyBuVFk7XnxI3T/E0uyb7PL7GNjONtfsoh+NqBBVUJVse0CUeSFfgJPoZy1ZOslQ=='
install_package zod 4.5.4 'sC95tT5iHHH9gtpj6A81kh+NEaRAUFN+qlUPDUbRfOMvNf5QCBqsb3WgvnpVtK5Y+4UfA6KqufotuTvMGiTlsA=='
