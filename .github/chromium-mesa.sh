#!/bin/sh
# Bun disables the GPU process's GL backend and Takten opts into SwiftShader.
# Select Mesa through ANGLE instead, preserving the WebView pipe and profile.
for arg do
  shift
  case "$arg" in
    --disable-gpu|--enable-unsafe-swiftshader) ;;
    *) set -- "$@" "$arg" ;;
  esac
done
exec /usr/lib/chromium/chromium-headless-shell --use-angle=gl --ignore-gpu-blocklist "$@"
