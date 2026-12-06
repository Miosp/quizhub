# Services

Rust workspace: the services `game`, `library` and `hosts`, the one-off job `migrate` and the functions in `lambdas`.

## Test

```sh
docker compose up -d --wait
cargo fmt --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
```

## Build for AWS

Everything is a static musl binary for arm64. Images need an arm64 host (another one needs QEMU and much longer):

```sh
docker buildx build --platform linux/arm64 --target game -t game .   # also library, hosts, migrate
./build-lambdas.sh                                                   # target/lambda/<name>/bootstrap
```

On other hosts `build-lambdas.sh` cross-compiles with [cargo-zigbuild](https://github.com/rust-cross/cargo-zigbuild),
which needs Zig, jq and the Rust standard library for `aarch64-unknown-linux-musl`. CI builds on arm64. On x86-64, `--platform linux/amd64`
checks that an image builds; the output does not run on AWS.

Images run as user 65532 and listen on port 8080. `DB_CA_FILE` is preset to the Amazon RDS certificate bundle in the
image. A health check inside the container: `wget -q -O /dev/null http://127.0.0.1:8080/health`.
