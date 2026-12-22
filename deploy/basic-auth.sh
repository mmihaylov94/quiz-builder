#!/bin/sh
# The site's login. nginx's image runs the scripts in /docker-entrypoint.d/ before it starts nginx; this one
# writes AUTH_USER and AUTH_PASSWORD_HASH (from the server's .env, via docker-compose.yml) to
# /tmp/htpasswd, which nginx.conf reads. Without a valid login it fails, and so does the container's
# start: the site never runs without its login.
set -eu

fail() {
	echo "$0: $*" >&2
	exit 1
}

[ -n "${AUTH_USER:-}" ] || fail "AUTH_USER is not set. On the server: deploy-quiz-builder set-login"
[ -n "${AUTH_PASSWORD_HASH:-}" ] || fail "AUTH_PASSWORD_HASH is not set. On the server: deploy-quiz-builder set-login"
case $AUTH_USER in
	*[!A-Za-z0-9._@-]*) fail "AUTH_USER may only have letters, digits and . _ @ -" ;;
esac
# A crypt() hash nginx can check: SHA-512 or SHA-256 crypt (musl), bcrypt, or Apache's MD5 (nginx itself).
case $AUTH_PASSWORD_HASH in
	'$6$'* | '$5$'* | '$2y$'* | '$2b$'* | '$apr1$'*) ;;
	*) fail "AUTH_PASSWORD_HASH is not a password hash (it starts with \$6\$). Make one with: deploy-quiz-builder set-login" ;;
esac

umask 077
printf '%s:%s\n' "$AUTH_USER" "$AUTH_PASSWORD_HASH" > /tmp/htpasswd
echo "$0: the site asks for a login (user $AUTH_USER)"
