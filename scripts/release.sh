#!/bin/bash

# ============================================================
# HITLIMIT RELEASE SCRIPT
# ============================================================
# Verifies, tags and pushes. The tag starts .github/workflows/release.yml,
# which runs the tests, publishes the three packages to npm and creates the
# GitHub release. This script does not publish.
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
# A prerelease (2.1.0-rc.1) may be tagged on its own branch, before it is merged
PRERELEASE=false
if [[ "$VERSION" == *-* ]]; then PRERELEASE=true; fi
if [ "$BRANCH" != "main" ] && [ "$PRERELEASE" = false ]; then
    echo -e "${RED}Must be on main branch (currently on $BRANCH)${NC}"
    exit 1
fi

if [ -n "$(git status --porcelain)" ]; then
    echo -e "${RED}Uncommitted changes detected${NC}"
    echo "   Please commit or stash your changes first."
    exit 1
fi

git fetch origin "$BRANCH" --tags --quiet
if [ "$(git rev-parse HEAD)" != "$(git rev-parse FETCH_HEAD)" ]; then
    echo -e "${RED}Local $BRANCH is not the same commit as on GitHub${NC}"
    echo "   Pull or push first: the tag must point at a commit that is on GitHub."
    exit 1
fi

if git rev-parse "v$VERSION" >/dev/null 2>&1; then
    echo -e "${RED}Tag v$VERSION already exists${NC}"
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
echo -e "${YELLOW}About to tag v$VERSION and push it. GitHub Actions will then test and publish:${NC}"
echo "   - @joint-ops/hitlimit-types@$VERSION"
echo "   - @joint-ops/hitlimit@$VERSION"
echo "   - @joint-ops/hitlimit-bun@$VERSION"
if [ "$PRERELEASE" = true ]; then
    echo "   under npm's 'next' tag ('latest' does not move)"
else
    echo "   under npm's 'latest' tag"
fi
echo ""
read -p "Continue? (y/N) " -n 1 -r
echo ""

if [[ ! $REPLY =~ ^[Yy]$ ]]; then
    echo "Aborted."
    exit 1
fi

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
echo -e "${GREEN}Tag v$VERSION pushed. The release workflow is running.${NC}"
echo -e "${GREEN}============================================================${NC}"
echo ""
echo "Watch it: https://github.com/JointOps/hitlimit-monorepo/actions/workflows/release.yml"
echo ""
echo "When it is green:"
echo "  - https://www.npmjs.com/package/@joint-ops/hitlimit-types"
echo "  - https://www.npmjs.com/package/@joint-ops/hitlimit"
echo "  - https://www.npmjs.com/package/@joint-ops/hitlimit-bun"
echo "  - https://github.com/JointOps/hitlimit-monorepo/releases/tag/v$VERSION"
echo ""
echo "If it fails: fix the cause and re-run the failed jobs. Packages already on npm are skipped."
echo ""
