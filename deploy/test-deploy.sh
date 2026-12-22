#!/usr/bin/env bash
# deploy.sh, docker-compose.yml and the login together, with real Docker (CI runs it after the smoke test),
# the way the server uses them: through the links deploy-, rollback- and status-quiz-builder.
# - set-login writes .env; without a login nothing is deployed;
# - deploy-quiz-builder with no argument finds the commit from the :main image's label and runs it;
# - the site then asks for exactly that login (so the "$" signs of the hash got through compose);
# - a new login restarts the container with the new password.
# The image goes under a registry name nothing answers on, so every pull fails at once and deploy.sh
# uses the local copies: the image CI just built, not one from GHCR.
#
#   deploy/test-deploy.sh <image>:<40-hex commit SHA>      (the image must carry the revision label)
set -euo pipefail

readonly REF=${1:?usage: deploy/test-deploy.sh <image>:<sha>}
readonly SHA=${REF##*:}
readonly IMAGE=localhost:5999/quiz-builder-test
readonly NETWORK=traefik_proxy
export QUIZ_BUILDER_SITE_CHECK_TRIES=1   # quiz.test has no site to check
HERE=$(cd "$(dirname "$0")" && pwd)
DIR=$(mktemp -d)
BIN=$(mktemp -d)
readonly HERE DIR BIN
made_network=

fail() {
	echo "deploy test: $*" >&2
	(cd "$DIR" && docker compose logs --tail 30 web >&2) || true
	exit 1
}
cleanup() {
	(cd "$DIR" && docker compose down > /dev/null 2>&1) || true
	docker image rm "$IMAGE:$SHA" "$IMAGE:main" > /dev/null 2>&1 || true
	if [[ -n $made_network ]]; then
		docker network rm "$NETWORK" > /dev/null 2>&1 || true
	fi
	rm -rf "$DIR" "$BIN"
}
trap cleanup EXIT
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
site() { echo "http://$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' quiz-builder):8080"; }

[[ $(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$REF") == "$SHA" ]] ||
	fail "$REF has no org.opencontainers.image.revision label with its commit"
docker tag "$REF" "$IMAGE:$SHA"
docker tag "$REF" "$IMAGE:main"

# The deploy directory and the links, as in /opt/quiz-builder and /usr/local/bin.
cp "$HERE/deploy.sh" "$HERE/docker-compose.yml" "$DIR/"
cp "$HERE/.env.example" "$DIR/.env"
chmod +x "$DIR/deploy.sh"
for name in deploy rollback status; do
	ln -s "$DIR/deploy.sh" "$BIN/$name-quiz-builder"
done
sed -i "s#^IMAGE=.*#IMAGE=$IMAGE#; s#^SITE_HOST=.*#SITE_HOST=quiz.test#" "$DIR/.env"
if ! docker network inspect "$NETWORK" > /dev/null 2>&1; then
	docker network create "$NETWORK" > /dev/null
	made_network=1
fi
cd /

"$BIN/deploy-quiz-builder" > /dev/null 2>&1 && fail "a deploy without a login went ahead"
printf 'teacher\nfirst-password-1\nfirst-password-1\n' | "$BIN/deploy-quiz-builder" set-login || fail "set-login failed"
"$BIN/deploy-quiz-builder" || fail "the deploy of the newest image failed"
grep -qx "TAG=$SHA" "$DIR/.env" || fail "the deploy did not pin the commit from the :main label"
base=$(site)
[[ $(code "$base/") == 401 ]] || fail "the site answers without the login"
[[ $(code -u teacher:first-password-1 "$base/") == 200 ]] || fail "the login from set-login is refused"
out=$("$BIN/deploy-quiz-builder" 2>&1) || fail "a second deploy failed: $out"
[[ $out == *"already running $SHA"* ]] || fail "a second deploy of the same image did something: $out"

printf 'teacher\nsecond-password-2\nsecond-password-2\n' | "$BIN/deploy-quiz-builder" set-login || fail "changing the login failed"
base=$(site)
[[ $(code -u teacher:first-password-1 "$base/") == 401 ]] || fail "the old password still works"
[[ $(code -u teacher:second-password-2 "$base/") == 200 ]] || fail "the new password is refused"
status=$("$BIN/status-quiz-builder") || fail "status-quiz-builder failed"
echo "$status"
[[ $status == *"commit: $SHA"* && $status == *"login: teacher"* && $status == *"running healthy"* ]] || fail "status is wrong"
"$BIN/rollback-quiz-builder" > /dev/null 2>&1 && fail "a rollback without an earlier image went ahead"

echo "deploy test: passed"
