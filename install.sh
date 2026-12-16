#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VERSION=$(node -pe "require('$SCRIPT_DIR/package.json').version" 2>/dev/null || echo "1.1.0")
VSIX_PATH="$SCRIPT_DIR/cf-pilot-$VERSION.vsix"
INSTALLED=0

for cli in antigravity-ide antigravity code; do
  if command -v "$cli" >/dev/null 2>&1; then
    echo "Installing into $cli..."
    "$cli" --install-extension "$VSIX_PATH" --force
    INSTALLED=1
  fi
done

if [ "$INSTALLED" -eq 0 ]; then
  echo "No Antigravity IDE or VS Code CLI found in PATH."
  echo "Install manually via Extensions -> '...' -> Install from VSIX... -> $VSIX_PATH"
  exit 1
fi

echo "Done! Reload your IDE window (Developer: Reload Window)."
