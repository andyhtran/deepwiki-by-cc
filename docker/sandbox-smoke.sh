#!/usr/bin/env bash
# Model-free smoke test for the agent-sandbox prerequisites inside the
# container. Exercises the syscall families the custom seccomp profile
# (docker/seccomp-bwrap.json) must permit — unprivileged user namespaces,
# in-namespace mounts, pivot_root, and UTS hostname — without needing an API
# key, network access, or a model call. Binary pass/fail in seconds.
#
# Run from the host after every image/profile change:
#   bun run smoke:sandbox
#   (= docker compose run --rm --no-deps --entrypoint /opt/claude-defaults/sandbox-smoke.sh deepwiki)
#
# This only proves the syscalls are permitted. The app's per-job sandbox
# preflight remains the with-model check that the real agent runtime can
# read files through its sandbox.
set -u

PATH="$PATH:/usr/sbin:/sbin"
failures=0

check() {
	local name="$1"
	shift
	if "$@" >/dev/null 2>&1; then
		echo "ok   $name"
	else
		echo "FAIL $name"
		failures=$((failures + 1))
	fi
}

if ! command -v unshare >/dev/null 2>&1; then
	echo "SKIP: util-linux 'unshare' not found in image; cannot exercise namespace syscalls." >&2
	exit 3
fi

check "user namespace (clone/unshare CLONE_NEWUSER)" \
	unshare --user --map-root-user true

check "mount inside user+mount namespace (tmpfs)" \
	unshare --user --map-root-user --mount sh -c 'mount -t tmpfs tmpfs /tmp && echo mounted'

check "pivot_root inside user+mount namespace" \
	unshare --user --map-root-user --mount sh -c '
		mount -t tmpfs tmpfs /tmp &&
		mkdir -p /tmp/newroot/oldroot &&
		mount --bind /tmp/newroot /tmp/newroot &&
		cd /tmp/newroot &&
		pivot_root . oldroot'

check "sethostname inside user+uts namespace" \
	unshare --user --map-root-user --uts sh -c 'hostname sandbox-smoke'

if command -v bwrap >/dev/null 2>&1; then
	check "bubblewrap end-to-end (bwrap --ro-bind / / true)" \
		bwrap --ro-bind / / --unshare-all --die-with-parent true
else
	echo "note: no standalone bwrap binary in PATH (the agent CLI bundles its own runner); syscall checks above still cover the profile."
fi

if [ "$failures" -gt 0 ]; then
	echo ""
	echo "$failures check(s) failed. The container is blocking namespace/mount syscalls the agent sandbox needs."
	echo "Check docker/seccomp-bwrap.json (final allow-block) and the security_opt entries in docker-compose.yml."
	exit 1
fi

echo ""
echo "All sandbox prerequisite checks passed."
