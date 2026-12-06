FROM grafana/k6:2.4.0 AS k6

FROM alpine:3.23
RUN apk add --no-cache aws-cli coreutils
COPY --from=k6 /usr/bin/k6 /usr/bin/k6
COPY lib /load/lib
COPY scenarios /load/scenarios
COPY run.sh /load/run.sh
USER 65532:65532
ENV HOME=/tmp
ENTRYPOINT ["/load/run.sh"]
