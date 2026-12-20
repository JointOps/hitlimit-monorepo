#!/bin/bash

# ============================================================
# HITLIMIT RELEASE SCRIPT
# ============================================================
# Releases all packages to npm
# ============================================================

set -e

echo "Starting release process..."
echo ""

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
NC='\033[0m'

# ============================================================
# Pre-flight checks
# ============================================================

if [ ! -f "VERSION" ]; then
    echo -e "${RED}VERSION file not found${NC}"
    exit 1
fi

VERSION=$(cat VERSION | tr -d '\n')
echo "Releasing version: $VERSION"
echo ""

BRANCH=$(git rev-parse --abbrev-ref HEAD)
if [ "$BRANCH" != "main" ]; then
    echo -e "${RED}Must be on main branch (currently on $BRANCH)${NC}"
    exit 1
fi

if [ -n "$(git status --porcelain)" ]; then
    echo -e "${RED}Uncommitted changes detected${NC}"
    echo "   Please commit or stash your changes first."
    exit 1
fi

if ! npm whoami &> /dev/null; then
    echo -e "${RED}Not logged in to npm${NC}"
    echo "   Run: npm login"
    exit 1
fi

# ============================================================
# Run verification
# ============================================================

echo -e "${CYAN}Running pre-release verification...${NC}"
echo ""

if ! ./scripts/verify-release.sh; then
    echo -e "${RED}Verification failed. Aborting release.${NC}"
    exit 1
fi

# ============================================================
# Confirm release
# ============================================================

echo ""
echo -e "${YELLOW}About to release:${NC}"
echo "   - @joint-ops/hitlimit-types@$VERSION"
echo "   - @joint-ops/hitlimit@$VERSION"
echo "   - @joint-ops/hitlimit-bun@$VERSION"
echo ""
read -p "Continue? (y/N) " -n 1 -r
echo ""

if [[ ! $REPLY =~ ^[Yy]$ ]]; then
    echo "Aborted."
    exit 1
fi

# ============================================================
# Publish packages
# ============================================================

echo ""
echo -e "${CYAN}Publishing packages...${NC}"
echo ""

echo "Publishing @joint-ops/hitlimit-types..."
cd packages/types
npm publish --access public
cd ../..

echo "Publishing hitlimit..."
# npm cannot resolve the relative image paths of the README: point them at the release tag
node scripts/readme-for-npm.mjs packages/hitlimit "$VERSION"
# npm does not understand workspace:*; publish with the real version, then put it back
node -e "
const fs = require('fs');
const pkg = require('./packages/hitlimit/package.json');
pkg.dependencies['@joint-ops/hitlimit-types'] = '$VERSION';
fs.writeFileSync('./packages/hitlimit/package.json', JSON.stringify(pkg, null, 2) + '\n');
"
cd packages/hitlimit
npm publish --access public
cd ../..
git checkout -- packages/hitlimit/README.md packages/hitlimit/package.json

echo "Publishing hitlimit-bun..."
# Temporarily update @joint-ops/hitlimit-types dependency to version number for npm
node -e "
const fs = require('fs');
const pkg = require('./packages/hitlimit-bun/package.json');
pkg.dependencies['@joint-ops/hitlimit-types'] = '$VERSION';
fs.writeFileSync('./packages/hitlimit-bun/package.json', JSON.stringify(pkg, null, 2) + '\n');
"
node scripts/readme-for-npm.mjs packages/hitlimit-bun "$VERSION"
cd packages/hitlimit-bun
npm publish --access public
cd ../..
git checkout -- packages/hitlimit-bun/README.md
# Restore file: reference for local development
node -e "
const fs = require('fs');
const pkg = require('./packages/hitlimit-bun/package.json');
pkg.dependencies['@joint-ops/hitlimit-types'] = 'file:../types';
fs.writeFileSync('./packages/hitlimit-bun/package.json', JSON.stringify(pkg, null, 2) + '\n');
"

# ============================================================
# Create git tag
# ============================================================

echo ""
echo -e "${CYAN}Creating git tag...${NC}"

git tag -a "v$VERSION" -m "Release v$VERSION"
git push origin "v$VERSION"

# ============================================================
# Done
# ============================================================

echo ""
echo -e "${GREEN}============================================================${NC}"
echo -e "${GREEN}Release v$VERSION complete!${NC}"
echo -e "${GREEN}============================================================${NC}"
echo ""
echo "Published:"
echo "  - https://www.npmjs.com/package/@joint-ops/hitlimit-types"
echo "  - https://www.npmjs.com/package/@joint-ops/hitlimit"
echo "  - https://www.npmjs.com/package/@joint-ops/hitlimit-bun"
echo ""
echo "Next steps:"
echo "  1. Create GitHub release: https://github.com/JointOps/hitlimit-monorepo/releases/new?tag=v$VERSION"
echo "  2. Announce on social media"
echo ""
