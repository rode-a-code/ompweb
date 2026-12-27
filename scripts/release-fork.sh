#!/usr/bin/env bash
# Publishes this fork's current version (docs/FORK.md): builds the package, pushes owner/main and the rode-v tag, and
# replaces the `releases` branch, which the install command downloads from. --dry-run stops before the first push.
set -euo pipefail
cd "$(dirname "$0")/.."

version="$(node -p 'require("./package.json").version')"
tag="rode-v$version"
fail() { echo "release-fork: $1" >&2; exit 1; }

[[ "$version" == *-rode.* ]] || fail "version $version is not a fork version (<upstream version>-rode.N)"
[[ "$(git branch --show-current)" == owner/main ]] || fail "switch to owner/main first"
[[ -z "$(git status --porcelain)" ]] || fail "commit or remove local changes first"
grep -qF "## [v$version]" CHANGELOG.md || fail "CHANGELOG.md has no section for v$version"
if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
  [[ "$(git rev-parse "$tag^{commit}")" == "$(git rev-parse HEAD)" ]] || fail "$tag exists on another commit; bump the version"
fi

out="$(git rev-parse --git-dir)/release-fork"
rm -rf "$out"
mkdir -p "$out"
trap 'rm -rf "$out"' EXIT
npm pack --pack-destination "$out" >/dev/null # its prepack step builds the client
mv "$out"/*.tgz "$out/ompweb.tgz"
(cd "$out" && sha256sum ompweb.tgz > ompweb.tgz.sha256)
printf '# ompweb fork: built package\n\nVersion %s (tag `%s`). Install or update:\n\n```bash\nnpm install -g --allow-remote=all https://github.com/rode-a-code/ompweb/raw/releases/ompweb.tgz\n```\n\nSource and notes: branch `owner/main`, `docs/FORK.md`.\n' \
  "$version" "$tag" > "$out/README.md"

tree="$(for file in README.md ompweb.tgz ompweb.tgz.sha256; do
  printf '100644 blob %s\t%s\n' "$(git hash-object -w --no-filters "$out/$file")" "$file"
done | git mktree)"
commit="$(git commit-tree "$tree" -m "release: $version")"
echo "built $version: $(cat "$out/ompweb.tgz.sha256")"
if [[ "${1:-}" == --dry-run ]]; then
  echo "dry run: nothing pushed"
  exit 0
fi

git rev-parse -q --verify "refs/tags/$tag" >/dev/null || git tag "$tag"
git push origin owner/main "$tag"
git push --force origin "$commit:refs/heads/releases"
echo "released $version"
