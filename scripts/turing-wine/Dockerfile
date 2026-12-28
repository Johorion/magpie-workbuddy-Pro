FROM node:22-bookworm-slim
ENV DEBIAN_FRONTEND=noninteractive
RUN sed -i 's|deb.debian.org|mirrors.aliyun.com|g; s|security.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list.d/debian.sources \
 && apt-get update \
 && apt-get install -y --no-install-recommends wine64 p7zip-full curl unzip python3 ca-certificates xz-utils tini \
 && rm -rf /var/lib/apt/lists/*
ENV HOME=/data \
    WORKBUDDY_TURING_SHIM_DIR=/data/magpie-workbuddy-turing-shim \
    WINEDEBUG=-all \
    WINEDLLOVERRIDES=winemenubuilder.exe=d \
    PORT=4618
COPY opt/workbuddy-turing /opt/workbuddy-turing
COPY server.mjs /opt/workbuddy-turing/server.mjs
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh /opt/workbuddy-turing/scripts/setup-shim.sh \
 && mkdir -p /data/magpie-workbuddy-turing-shim
EXPOSE 4618
ENTRYPOINT ["/usr/bin/tini","--","/usr/local/bin/entrypoint.sh"]