#!/bin/sh
# Deploy FORMA: give the offline cache a new version name, commit everything, and push.
# Usage: ./deploy.sh "What changed"
set -e
cd "$(dirname "$0")"
msg="${1:-Update FORMA}"
v="forma-$(date -u +%Y%m%d-%H%M%S)"
sed -i '' "s/^const VERSION = '[^']*';/const VERSION = '$v';/" sw.js
git add -A
git commit -m "$msg"
git push
echo "Deployed with cache version $v. The live site updates in about a minute."
