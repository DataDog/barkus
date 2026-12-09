.PHONY: ffi go-example test-go wasm test-js test clean license-3rdparty

ffi:
	cargo build -p barkus-ffi --release

go-example: ffi
	go build -o target/release/barkus-gen ./go/cmd/barkus-gen

test-go: ffi
	go test ./go/pkg/barkus/...

# WebAssembly module used by the JavaScript package (js/). The getrandom cfg is set
# here and not only in .cargo/config.toml because a RUSTFLAGS environment variable
# (as set in CI) overrides the config file.
wasm:
	RUSTFLAGS="$${RUSTFLAGS:-} --cfg getrandom_backend=\"unsupported\"" \
		cargo build -p barkus-wasm --release --target wasm32-unknown-unknown
	cp target/wasm32-unknown-unknown/release/barkus_wasm.wasm js/barkus.wasm

test-js: wasm
	cargo build -p barkus-cli --release
	cd js && BARKUS_CLI=../target/release/barkus-cli npm test

test: test-go test-js
	cargo test --workspace

license-3rdparty:
	GOOS=linux GOARCH=amd64 dd-license-attribution generate-sbom --format csv \
		--only-transitive-dependencies \
		--override-spec .ddla-overrides \
		https://github.com/DataDog/barkus > LICENSE-3rdparty.csv

clean:
	cargo clean
	rm -f target/release/barkus-gen js/barkus.wasm
