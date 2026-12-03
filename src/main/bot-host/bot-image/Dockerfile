FROM debian:bookworm-slim

ARG TARGETARCH=amd64

ENV DEBIAN_FRONTEND=noninteractive
ENV DISPLAY=:99
ENV HOME=/data
ENV TZ=UTC
ENV OMP_BOT_PROFILE=desktop

LABEL omp.bot.profile="desktop"

RUN apt-get update && apt-get install -y --no-install-recommends \
	at-spi2-core \
	ca-certificates \
	chromium \
	curl \
	dbus-x11 \
	fonts-noto-cjk \
	git \
	libatk-adaptor \
	procps \
	scrot \
	supervisor \
	tini \
	tzdata \
	websockify \
	novnc \
	x11vnc \
	xfce4 \
	x11-utils \
	xauth \
	xclip \
	xdotool \
	xvfb \
	&& ln -snf /usr/share/zoneinfo/$TZ /etc/localtime \
	&& echo $TZ > /etc/timezone \
	&& rm -rf /var/lib/apt/lists/* \
	&& useradd --create-home --uid 1000 bot \
	&& mkdir -p /data/workspace /data/browser-profile /data/downloads /data/artifacts /data/.omp/agent /var/log/supervisor \
	&& chown -R bot:bot /data /var/log/supervisor

COPY resources/omp.linux-${TARGETARCH} /usr/local/bin/omp
COPY src/main/bot-host/bot-image/supervisord.conf /etc/supervisor/conf.d/omp-bot-desktop.conf
COPY src/main/bot-host/bot-image/start-desktop.sh /usr/local/bin/start-desktop
COPY src/main/bot-host/bot-image/omp-bot-routines.js /usr/local/lib/omp-bot-routines.js
COPY src/main/bot-host/bot-image/omp-bot-routines.md /usr/local/lib/omp-bot-routines.md
RUN chmod +x /usr/local/bin/start-desktop /usr/local/bin/omp

USER bot
WORKDIR /data/workspace
VOLUME ["/data"]

ENTRYPOINT ["/usr/bin/tini", "-s", "--", "/usr/local/bin/start-desktop"]
