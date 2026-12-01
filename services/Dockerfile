# syntax=docker/dockerfile:1
FROM rust:1.100-alpine3.23@sha256:b9b9d6f45c5f82e9e4fa064028381e9fda9092f38dd880f90d5471355b4711ee AS build
RUN apk add --no-cache musl-dev gcc g++ make cmake
ARG TARGETARCH
WORKDIR /build
COPY . .
# The target of this toolchain is static musl. The directory is a cache and not part of the image.
RUN --mount=type=cache,target=/usr/local/cargo/registry --mount=type=cache,target=/build/target,id=target-$TARGETARCH \
    cargo build --release --locked -p game -p library -p hosts -p migrate -p lambdas \
    && mkdir -p /out/services /out/lambda \
    && for name in game library hosts migrate; do cp target/release/$name /out/services/; done \
    && for source in lambdas/src/bin/*.rs; do \
        name=$(basename "$source" .rs) \
        && mkdir "/out/lambda/$name" \
        && cp "target/release/$name" "/out/lambda/$name/bootstrap" || exit 1; \
    done

# Only files, for `docker build --output`.
FROM scratch AS lambda
COPY --from=build /out/lambda /

FROM alpine:3.23@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2 AS runtime
# Signs the certificates of all RDS databases. Amazon replaces the bundle now and then; check the new one
# before changing the checksum.
ADD --chmod=444 --checksum=sha256:90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b \
    https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/rds-ca.pem
ENV DB_CA_FILE=/etc/ssl/rds-ca.pem
USER 65532:65532

FROM runtime AS game
COPY --from=build /out/services/game /usr/local/bin/
EXPOSE 8080
ENTRYPOINT ["game"]

FROM runtime AS library
COPY --from=build /out/services/library /usr/local/bin/
EXPOSE 8080
ENTRYPOINT ["library"]

FROM runtime AS hosts
COPY --from=build /out/services/hosts /usr/local/bin/
EXPOSE 8080
ENTRYPOINT ["hosts"]

FROM runtime AS migrate
COPY --from=build /out/services/migrate /usr/local/bin/
ENTRYPOINT ["migrate"]
