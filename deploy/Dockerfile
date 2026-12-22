# Quiz generator website, built from the repository root:
#   docker build -f deploy/Dockerfile -t quiz-builder .
# Only site/ and deploy/ are sent to the build (.dockerignore): no fonts or example projects.
# nginx runs as an unprivileged user (101) on port 8080.
FROM nginxinc/nginx-unprivileged:1.30-alpine

COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY site/ /usr/share/nginx/html/

# Compressed copies for gzip_static, so nothing is compressed per request (the 35 MB engine goes out as 12 MB).
USER root
RUN find /usr/share/nginx/html -type f \( -name '*.wasm' -o -name '*.js' -o -name '*.css' -o -name '*.html' -o -name '*.txt' \) \
        -exec sh -c 'gzip -9 -c "$1" > "$1.gz"' _ {} \; \
    && chmod -R a+rX /usr/share/nginx/html
USER 101

EXPOSE 8080
# Every 2 s while starting, so a deploy sees "healthy" within seconds (Docker Engine 25 or later;
# older engines check every 30 s from the start).
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --start-interval=2s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1:8080/ || exit 1
