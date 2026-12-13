#!/bin/sh
export MAUTRIX_VERSION=$(cat ../go.mod | grep 'maunium.net/go/mautrix ' | head -n1 | awk '{ print $2 }')
export GOOS=js
export GOARCH=wasm
export CGO_ENABLED=0

# Some dependencies compile regexes with large counted repetitions such as
# {1,256} at package init. Go's regexp compiler recurses about 500 levels deep
# on those, and in a browser that runs on the wasm stack, which overflows in
# Safari on iOS ("RangeError: Maximum call stack size exceeded") before gomuks
# has started. wasm-patches/ has one patch per module that replaces the bounds
# with + or *. This copies each module, applies its patch, and builds with a
# temporary go.mod that replaces the module with the copy, so ../go.mod, the
# module cache and native builds are left alone. A patch that no longer
# applies fails the build.
PATCHED=$(mktemp -d)
trap 'chmod -R u+w "$PATCHED"; rm -rf "$PATCHED"' EXIT
cp ../go.mod "$PATCHED/go.mod"
cp ../go.sum "$PATCHED/go.sum"
for PATCH in wasm-patches/*.patch; do
	MODULE=$(basename "$PATCH" .patch | tr _ /)
	MODDIR=$(cd .. && go list -m -f '{{.Dir}}' "$MODULE") || exit 2
	[ -n "$MODDIR" ] || { echo "$PATCH: module $MODULE not found" >&2; exit 2; }
	COPY="$PATCHED/$(basename "$PATCH" .patch)"
	cp -r "$MODDIR" "$COPY"
	chmod -R u+w "$COPY"
	(cd "$COPY" && patch -p1 < "$OLDPWD/$PATCH") || { echo "$PATCH does not apply to $MODULE" >&2; exit 2; }
	echo "replace $MODULE => $COPY" >> "$PATCHED/go.mod"
done

GO_LDFLAGS="-X go.mau.fi/gomuks/version.Tag=$(git describe --exact-match --tags 2>/dev/null) -X go.mau.fi/gomuks/version.Commit=$(git rev-parse HEAD) -X 'go.mau.fi/gomuks/version.BuildTime=`date -Iseconds`' -X 'maunium.net/go/mautrix.GoModVersion=$MAUTRIX_VERSION'"
go build -modfile "$PATCHED/go.mod" -ldflags "$GO_LDFLAGS" -o src/api/wasm/_gomuks.wasm -tags "sqlite_fts5 $GO_BUILD_TAGS" ../cmd/wasmuks || exit 2
