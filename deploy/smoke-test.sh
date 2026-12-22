#!/usr/bin/env bash
# Starts the image under the server's limits (deploy/docker-compose.yml) and checks what the site needs:
# - without a login (or with a broken one) the container does not start;
# - healthy; nothing but /healthz is served without the login, and a wrong password gets nothing;
# - pages, engine and default font served with the right types, the engine compressed, the security and
#   cache headers set (private: no shared cache such as Cloudflare's may keep what is behind the login);
# - nothing in the image that must not be published (other fonts, example projects, audio/video files).
#
#   deploy/smoke-test.sh <image>      (CI runs it on every build; PORT=18080 by default)
set -euo pipefail

readonly IMAGE=${1:?usage: deploy/smoke-test.sh <image>}
readonly NAME=quiz-builder-smoke
readonly PORT=${PORT:-18080}
readonly BASE=http://127.0.0.1:$PORT
readonly LOGIN_USER=smoke
readonly DEFAULT_FONT=fonts/Rubik-VariableFont_wght.ttf
PASSWORD=$(openssl rand -hex 16)
HASH=$(printf '%s\n' "$PASSWORD" | openssl passwd -6 -stdin)
readonly PASSWORD HASH

cleanup() { docker rm -f "$NAME" "$NAME-nologin" > /dev/null 2>&1 || true; }
trap cleanup EXIT
fail() {
	echo "smoke test: $*" >&2
	docker logs --tail 30 "$NAME" >&2 || true
	exit 1
}
run_limited() {
	docker run --detach --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges --memory 64m "$@" > /dev/null
}
# code [curl options] <url>: the status code, without the login.  get [curl options] <url>: with it.
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
get() { curl -s -u "$LOGIN_USER:$PASSWORD" "$@"; }
code_in() { get -o /dev/null -w '%{http_code}' "$@"; }
# header <name> [curl options] <url>: the value of one response header.
header() {
	local name=$1
	shift
	curl -s -o /dev/null -D - "$@" | tr -d '\r' | grep -i "^$name:" | head -n 1 | cut -d' ' -f2-
}

cleanup

# Without a login, and with a password where the hash belongs, the container stops at once.
for opts in "" "--env AUTH_USER=teacher --env AUTH_PASSWORD_HASH=plain-password"; do
	docker rm -f "$NAME-nologin" > /dev/null 2>&1 || true
	# shellcheck disable=SC2086 # $opts is a list of options
	run_limited --name "$NAME-nologin" $opts "$IMAGE"
	state=running
	for _ in $(seq 1 20); do
		state=$(docker inspect --format '{{.State.Status}}' "$NAME-nologin")
		[[ $state == exited ]] && break
		sleep 0.5
	done
	[[ $state == exited ]] || fail "the container runs without a valid login (${opts:-no AUTH_ settings})"
	logs=$(docker logs "$NAME-nologin" 2>&1)
	[[ $logs == *AUTH_* ]] || fail "no message about the missing login: $logs"
done

run_limited --name "$NAME" --publish "127.0.0.1:$PORT:8080" \
	--env AUTH_USER="$LOGIN_USER" --env AUTH_PASSWORD_HASH="$HASH" "$IMAGE"
status=starting
for _ in $(seq 1 30); do
	status=$(docker inspect --format '{{.State.Health.Status}}' "$NAME")
	[[ $status == healthy ]] && break
	sleep 1
done
[[ $status == healthy ]] || fail "the container is not healthy ($status)"

# The login.
[[ $(code "$BASE/healthz") == 200 ]] || fail "/healthz does not answer 200 without the login"
for path in "" app/editor.js template/quiz.html vendor/ffmpeg/ffmpeg-core.wasm "$DEFAULT_FONT" missing.html; do
	[[ $(code "$BASE/$path") == 401 ]] || fail "/$path answers without the login"
done
[[ $(header www-authenticate "$BASE/") == Basic* ]] || fail "no basic-auth challenge"
[[ $(code -u "$LOGIN_USER:wrong-$PASSWORD" "$BASE/") == 401 ]] || fail "a wrong password is let in"
[[ $(code -u "someone:$PASSWORD" "$BASE/") == 401 ]] || fail "a wrong user name is let in"

# The site, with the login.
[[ $(code_in "$BASE/") == 200 ]] || fail "/ does not answer 200 with the login"
page=$(get "$BASE/")
[[ $page == *'Генератор на куизове'* ]] || fail "/ is not the generator"
for path in app/editor.js app/engine.js app/build.js template/quiz.html template/quiz_scoreboard.html \
	vendor/ffmpeg/worker.js vendor/ffmpeg/ffmpeg-core.js vendor/ffmpeg/README.txt "$DEFAULT_FONT" fonts/OFL.txt; do
	[[ $(code_in "$BASE/$path") == 200 ]] || fail "/$path does not answer 200"
done
auth=(-u "$LOGIN_USER:$PASSWORD")
[[ $(header content-security-policy "${auth[@]}" "$BASE/") == *"connect-src 'self'"* ]] || fail "no Content-Security-Policy"
[[ $(header content-type "${auth[@]}" "$BASE/app/editor.js") == *javascript* ]] || fail "JavaScript is not served as JavaScript"
[[ $(header content-type "${auth[@]}" "$BASE/vendor/ffmpeg/ffmpeg-core.wasm") == application/wasm ]] || fail "the engine is not served as application/wasm"
[[ $(header content-type "${auth[@]}" "$BASE/$DEFAULT_FONT") == font/ttf ]] || fail "the default font is not served as font/ttf"
[[ $(header content-encoding "${auth[@]}" -H 'Accept-Encoding: gzip' "$BASE/vendor/ffmpeg/ffmpeg-core.wasm") == gzip ]] || fail "the engine is not sent compressed"
size=$(get -H 'Accept-Encoding: gzip' -o /dev/null -w '%{size_download}' "$BASE/vendor/ffmpeg/ffmpeg-core.wasm")
((size < 20000000)) || fail "the compressed engine is $size bytes"
[[ $(header cache-control "${auth[@]}" "$BASE/") == "private, no-cache, no-transform" ]] || fail "the page may be cached by others"
[[ $(header cache-control "${auth[@]}" "$BASE/vendor/ffmpeg/ffmpeg-core.wasm") == "private, max-age=604800, no-transform" ]] || fail "the engine's caching is wrong"
[[ $(header cache-control "$BASE/") == private* ]] || fail "the login page may be cached by others"
[[ $(code_in "$BASE/examples/") == 404 && $(code_in "$BASE/README.md") == 404 ]] || fail "files outside site/ are served"

found=$(docker run --rm --entrypoint sh "$IMAGE" -c \
	"find / -xdev \( -iname '*aptos*' -o -iname '*.ttf' -o -iname '*.otf' -o -iname '*.woff*' -o -iname '*.zip' -o -iname '*.mp3' -o -iname '*.mp4' -o -iname '*.m4a' \) ! -path /usr/share/nginx/html/$DEFAULT_FONT -print 2> /dev/null" || true)
[[ -z $found ]] || fail "files that must not be published are in the image: $found"

echo "smoke test: passed"
