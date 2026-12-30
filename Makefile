#=============================================================================
UUID=$(shell python3 -c "import json; print(json.load(open('src/metadata.json'))['uuid'])")
SCHEMA=$(shell python3 -c "import json; print(json.load(open('src/metadata.json'))['settings-schema'])")
DOMAIN=$(shell python3 -c "import json; print(json.load(open('src/metadata.json'))['gettext-domain'])")
SRCDIR=src
BUILDDIR=build
PODIR=po
ABS_PODIR=$(abspath $(PODIR))
PO_FILES=$(wildcard $(PODIR)/*.po)
#=============================================================================
default_target: all
.PHONY: clean all zip pot po

clean:
	rm -rf $(BUILDDIR)

# build unpacked extension directory with compiled schemas and locales
all: clean
	mkdir -p $(BUILDDIR)/$(UUID)
	cp -r $(SRCDIR)/* $(BUILDDIR)/$(UUID)
	@if [ -d $(BUILDDIR)/$(UUID)/schemas ]; then \
		glib-compile-schemas $(BUILDDIR)/$(UUID)/schemas; \
	fi
	@for f in $(PO_FILES); do \
		lang=$$(basename "$$f" .po); \
		mkdir -p "$(BUILDDIR)/$(UUID)/locale/$$lang/LC_MESSAGES"; \
		msgfmt "$$f" -o "$(BUILDDIR)/$(UUID)/locale/$$lang/LC_MESSAGES/$(DOMAIN).mo"; \
	done

# build distributable archive using gnome-extensions pack
zip: clean
	mkdir -p $(BUILDDIR)
	gnome-extensions pack $(SRCDIR) \
		--force \
		--out-dir=$(BUILDDIR) \
		--extra-source=icons \
		--schema=schemas/$(SCHEMA).gschema.xml \
		$(if $(PO_FILES),--podir=$(ABS_PODIR),)

# extract translatable strings into .pot template
pot:
	mkdir -p $(PODIR)
	xgettext --from-code=UTF-8 --language=JavaScript \
		--keyword=_ \
		--package-name=$(DOMAIN) \
		--output=$(PODIR)/$(DOMAIN).pot \
		$(SRCDIR)/*.js

# update existing .po files from .pot template
po: pot
	@for f in $(PO_FILES); do \
		msgmerge --update --backup=none "$$f" "$(PODIR)/$(DOMAIN).pot"; \
	done
