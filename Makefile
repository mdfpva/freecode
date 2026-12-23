# FreeCode build and cleanup targets.
# `all` creates both the normal dist/ tree and the native SEA executable.
NPM ?= npm

PROJECT_CONFIG ?= freecode.json
DIST_PROJECT_CONFIG ?= dist/freecode.json
CONFIG_DIR ?= $(if $(FREECODE_CONFIG_DIR),$(FREECODE_CONFIG_DIR),$(if $(XDG_CONFIG_HOME),$(XDG_CONFIG_HOME)/freecode,$(HOME)/.config/freecode))
GLOBAL_CONFIG ?= $(CONFIG_DIR)/config.json
DATA_DIR ?= $(if $(FREECODE_DATA_DIR),$(FREECODE_DATA_DIR),$(if $(XDG_DATA_HOME),$(XDG_DATA_HOME)/freecode,$(HOME)/.local/share/freecode))
# Set EXTRA_CONFIG=/path/to/config.json to include a custom --config file in fclean.
EXTRA_CONFIG ?= $(FREECODE_CONFIG)

.PHONY: all clean fclean sfclean re

all:
	$(NPM) install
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

# Start over: remove installed dependencies, project-local FreeCode data,
# all default configs/build outputs, and the full FreeCode data dir (including sessions).
sfclean:
	@node -e 'const path=require("node:path"); const target=path.resolve(process.argv[1]); const cwd=process.cwd(); const home=path.resolve(process.env.HOME || process.env.USERPROFILE || cwd); if (target===path.parse(target).root || target===home || target===cwd || cwd.startsWith(target+path.sep)) { console.error(`Refusing unsafe DATA_DIR: $${target}`); process.exit(1); }' "$(DATA_DIR)"
	$(MAKE) fclean
	rm -rf node_modules .freecode
	@node -e 'require("node:fs").rmSync(require("node:path").resolve(process.argv[1]), { recursive: true, force: true });' "$(DATA_DIR)"

# Keep the requested order even when make is invoked with -j.
re:
	$(MAKE) fclean
	$(MAKE) all
