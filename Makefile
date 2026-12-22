# FreeCode build and cleanup targets.
# `all` creates both the normal dist/ tree and the native SEA executable.
NPM ?= npm

PROJECT_CONFIG ?= freecode.json
DIST_PROJECT_CONFIG ?= dist/freecode.json
CONFIG_DIR ?= $(if $(FREECODE_CONFIG_DIR),$(FREECODE_CONFIG_DIR),$(if $(XDG_CONFIG_HOME),$(XDG_CONFIG_HOME)/freecode,$(HOME)/.config/freecode))
GLOBAL_CONFIG ?= $(CONFIG_DIR)/config.json
# Set EXTRA_CONFIG=/path/to/config.json to include a custom --config file in fclean.
EXTRA_CONFIG ?= $(FREECODE_CONFIG)

.PHONY: all clean fclean re

all:
	$(NPM) run build
	$(NPM) run build:sea

# Remove compiler, bundle, package, and coverage outputs, while preserving configs
# (a project config may live in dist/ if init was run from that directory).
clean:
	rm -rf dist/core dist/node dist/web coverage
	rm -f dist/cli.js dist/cli.js.map dist/version.js dist/version.js.map
	rm -f dist/freecode dist/freecode.exe dist/freecode-lite.mjs dist/freecode.apk
	rm -f ./*.tsbuildinfo
	@rmdir dist 2>/dev/null || true

# Also remove FreeCode's standard project/global config files. Session data is kept.
fclean: clean
	rm -f "$(PROJECT_CONFIG)" "$(DIST_PROJECT_CONFIG)" "$(GLOBAL_CONFIG)"
	@if [ -n "$(EXTRA_CONFIG)" ]; then rm -f "$(EXTRA_CONFIG)"; fi
	@rmdir dist 2>/dev/null || true
	@rmdir "$(CONFIG_DIR)" 2>/dev/null || true

# Keep the requested order even when make is invoked with -j.
re:
	$(MAKE) fclean
	$(MAKE) all
