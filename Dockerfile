FROM oven/bun:1-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN bun install --ignore-scripts --frozen-lockfile
COPY src ./src
COPY scripts ./scripts
COPY docs ./docs
RUN bun scripts/generate-embedded-docs.mjs && bun build --compile --minify src/cli.ts --outfile /app/sumi

FROM alpine:3.21
RUN apk add --no-cache libstdc++ libgcc ca-certificates wget \
  && addgroup -g 10001 -S sumi \
  && adduser -u 10001 -S -G sumi -h /data sumi \
  && mkdir -p /data \
  && chown -R sumi:sumi /data
COPY --from=builder /app/sumi /usr/local/bin/sumi
ENV SUMI_HOST=0.0.0.0 \
    SUMI_PORT=3000 \
    SUMI_DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 3000
USER sumi
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/v1/health | grep -q '"ok":true' || exit 1
ENTRYPOINT ["/usr/local/bin/sumi"]
CMD ["serve"]
