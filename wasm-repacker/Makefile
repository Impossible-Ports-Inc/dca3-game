#
# wasm-repacker: the repack tools from ../src/tools (and mkdcdisc), compiled
# to WebAssembly, plus the static page that drives them in the browser.
#
#   make            build every game into public/<game>/
#   make game GAME=miami   build just one
#   make dist       build + copy the finished site to built-page/
#   make serve      build + serve public/ on http://localhost:8000
#   make clean
#
# Needs: emscripten (emcc/em++ in PATH), node, git, make.
# Prebuilt game elfs must be in build/ (build/dca-liberty.elf, build/dca-miami.elf).
#

GAMES ?= liberty miami
GAME ?= liberty

EMCC ?= emcc
EMXX ?= em++
# resolved through the shell: a directory called "node" in PATH (emsdk has one) confuses make
NODE ?= $(shell command -v node)

BUILD := build
GB    := $(BUILD)/$(GAME)
PUB   := public/$(GAME)
WASM  := $(PUB)/wasm
DATA  := $(PUB)/data

MKDCDISC_URL ?= https://gitlab.com/simulant/mkdcdisc.git
MKDCDISC_REV ?= d158f773bdcd5972f79d1e5837ed3797cd0b578e
MKDCDISC_DIR := $(BUILD)/mkdcdisc

TOOLS := imgtool extract-sfx pack-sfx animtool coltool streamheaderpack adf2mp3 aud2adpcm texconv mkdcdisc mkdcdisc64
TOOL_MODULES := $(addprefix $(WASM)/,$(addsuffix .mjs,$(TOOLS)))

all:
	@for g in $(GAMES); do $(MAKE) --no-print-directory game GAME=$$g || exit 1; done

game: $(TOOL_MODULES) $(DATA)/manifest.json

# Variables (texconv object list, include paths, defines) come from the game's
# own Makefile, so there is a single source of truth.
$(GB)/vars.mk: scripts/gen.mjs ../$(GAME)/Makefile $(wildcard ../$(GAME)/*.mk)
	$(NODE) scripts/gen.mjs vars $(GAME)

ifeq ($(filter clean,$(MAKECMDGOALS)),)
include $(GB)/vars.mk
endif

# Common link flags: every tool is an ES module factory; the page instantiates
# a fresh copy per invocation, exactly like running the native binary once.
# The memory is imported so that a worker can hand the same (re-zeroed) one to
# every run: browsers limit how many wasm memories may be alive at once.
EM_LDFLAGS := \
	-sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker,node \
	-sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4GB -sSTACK_SIZE=8MB \
	-sINVOKE_RUN=0 -sEXIT_RUNTIME=1 -sFORCE_FILESYSTEM=1 \
	-sIMPORTED_MEMORY=1 -sEXPORTED_FUNCTIONS=_main,_sbrk \
	-sEXPORTED_RUNTIME_METHODS=callMain,FS,WORKERFS,ENV,TTY -lworkerfs.js

EXC := -fwasm-exceptions

#### Simple single-file tools (same sources as ../$(GAME)/Makefile) ####

$(WASM)/imgtool.mjs: ../src/tools/imgtool.cpp
$(WASM)/extract-sfx.mjs: ../src/tools/extract-sfx.cpp
$(WASM)/pack-sfx.mjs: ../src/tools/pack-sfx.cpp
$(WASM)/animtool.mjs: ../src/tools/animtool.cpp
$(WASM)/coltool.mjs: ../src/tools/coltool.cpp
$(WASM)/streamheaderpack.mjs: ../src/tools/streamheaderpack.cpp
$(WASM)/adf2mp3.mjs: ../src/tools/adf2mp3.cpp

$(WASM)/imgtool.mjs $(WASM)/extract-sfx.mjs $(WASM)/pack-sfx.mjs $(WASM)/animtool.mjs $(WASM)/coltool.mjs $(WASM)/streamheaderpack.mjs $(WASM)/adf2mp3.mjs:
	@mkdir -p $(@D)
	$(EMXX) -std=c++17 -O2 $(EXC) -o $@ $< $(EM_LDFLAGS)

$(WASM)/aud2adpcm.mjs: ../src/tools/aud2adpcm.c
	@mkdir -p $(@D)
	$(EMCC) -O3 -I../vendor/minimp3 -o $@ $< $(EM_LDFLAGS)

#### texconv (+ pvrtex linked in, reached through system()) ####

TEXCONV_OBJS := $(patsubst ../%.texconv.o,$(GB)/obj/%.o,$(GAME_OBJS_TEXCONV))
TEXCONV_CXXFLAGS := -std=c++2a -O3 -I../vendor/koshle -I../vendor/librw/src $(GAME_INCLUDE) \
	-I../vendor/emu -I../vendor/crypto -I../vendor/TriStripper/include \
	$(GAME_DEFINES) $(GAME_TEXCONV_DEFS) $(GAME_TEXCONV_FLAGS) \
	-Wno-everything

$(GB)/obj/%.o: ../%.cpp $(GB)/vars.mk
	@mkdir -p $(@D)
	$(EMXX) $(TEXCONV_CXXFLAGS) -MMD -MP -c -o $@ $<

PVRTEX_DIR := ../vendor/pvrtex
PVRTEX_NAMES := elbg mem log bprint avstring lfg crc md5 stb_image_impl \
	stb_image_write_impl stb_image_resize_impl optparse_impl pvr_texture \
	dither tddither vqcompress mycommon file_common \
	file_pvr file_tex file_dctex pvr_texture_encoder main
PVRTEX_OBJS := $(addprefix $(BUILD)/pvrtex/,$(addsuffix .o,$(PVRTEX_NAMES)))
PVRTEX_FLAGS := -O3 -I$(PVRTEX_DIR)/libavutil -I$(PVRTEX_DIR) \
	-DCONFIG_MEMORY_POISONING=0 -DHAVE_FAST_UNALIGNED=0 -Wno-everything \
	-Dmain=pvrtex_main

$(BUILD)/pvrtex/%.o: $(PVRTEX_DIR)/%.c
	@mkdir -p $(@D)
	$(EMCC) -std=gnu17 $(PVRTEX_FLAGS) -c -o $@ $<

$(BUILD)/pvrtex/%.o: $(PVRTEX_DIR)/%.cpp
	@mkdir -p $(@D)
	$(EMXX) -std=gnu++17 $(PVRTEX_FLAGS) -c -o $@ $<

$(BUILD)/shims/%.o: src/%.c
	@mkdir -p $(@D)
	$(EMCC) -O2 -c -o $@ $<

$(BUILD)/shims/%.o: src/%.cpp
	@mkdir -p $(@D)
	$(EMXX) -O2 -fexceptions -c -o $@ $<

$(WASM)/texconv.mjs: $(TEXCONV_OBJS) $(PVRTEX_OBJS) $(BUILD)/shims/texconv_system.o
	@mkdir -p $(@D)
	$(EMXX) -O3 -o $@ $(filter %.o,$^) $(EM_LDFLAGS) -sINITIAL_MEMORY=64MB

-include $(TEXCONV_OBJS:.o=.d)

#### mkdcdisc (fetched, not vendored) ####

$(MKDCDISC_DIR)/.fetched-$(MKDCDISC_REV):
	rm -rf $(MKDCDISC_DIR)
	git clone $(MKDCDISC_URL) $(MKDCDISC_DIR)
	git -C $(MKDCDISC_DIR) -c advice.detachedHead=false checkout $(MKDCDISC_REV)
	@touch $@

MK_SRC := $(MKDCDISC_DIR)/src
MK_OBJ := $(BUILD)/mkdcdisc-obj

MK_CXX_NAMES := main audio boot_checks build_cd build_gd plan cli disc_layout \
	duplicates input_files interrupt ip_boot iso_builder iso_reader logging \
	mr_image output_files progress temp_dir terminal sort_file \
	third_party/elf_parser/elf_parser third_party/makeip/crc third_party/scramble/scramble
MK_C_NAMES := \
	disc_image/formats/cdi disc_image/formats/mds disc_image/formats/nrg \
	disc_image/formats/gdi disc_image/disc_image disc_image/raw_sector \
	third_party/libedc/edc_ecc \
	$(addprefix third_party/libisofs/libisofs/, \
		builder node tree find image fsource fs_local fs_image messages \
		libiso_msgs stream filter filters/zisofs filters/gzip util util_rbtree \
		util_htable filesrc ecma119 ecma119_tree buffer rockridge rockridge_read \
		joliet hfsplus hfsplus_decompose hfsplus_classes hfsplus_case eltorito \
		system_area make_isohybrid_mbr iso1999 data_source aaip_0_2 md5)
MK_OBJS := $(addprefix $(MK_OBJ)/,$(addsuffix .o,$(MK_CXX_NAMES) $(MK_C_NAMES)))

MK_INC := -I$(MK_SRC) -I$(MK_OBJ)/gen -I$(MK_SRC)/third_party/libisofs/libisofs -I$(MK_SRC)/third_party/libedc
MK_EXC := -fexceptions
MK_CFLAGS := -O2 $(MK_INC) -Wno-everything -D_GNU_SOURCE -DHAVE_TIMEGM -DHAVE_TM_GMTOFF

$(MK_OBJ)/gen/version.h: $(MKDCDISC_DIR)/.fetched-$(MKDCDISC_REV)
	@mkdir -p $(@D)
	sed -e "s/@VERSION_STRING@/$$(sed -n "s/.*version: '\(.*\)'.*/\1/p" $(MKDCDISC_DIR)/meson.build | head -1)-wasm/" \
	    -e 's/@COPYRIGHT_STRING@/Copyright (C) Simulant and contributors/' \
	    $(MK_SRC)/version.h.in > $@

$(MK_OBJ)/%.o: $(MKDCDISC_DIR)/.fetched-$(MKDCDISC_REV) $(MK_OBJ)/gen/version.h Makefile
	@mkdir -p $(@D)
	@if [ -f $(MK_SRC)/$*.cpp ]; then \
		echo "$(EMXX) $*.cpp"; $(EMXX) -std=c++17 $(MK_EXC) $(MK_CFLAGS) $(if $(filter main,$*),-Dmain=mkdcdisc_main) -c -o $@ $(MK_SRC)/$*.cpp; \
	else \
		echo "$(EMCC) $*.c"; $(EMCC) -std=gnu99 $(MK_CFLAGS) -c -o $@ $(MK_SRC)/$*.c; \
	fi

# libisofs produces the image on a writer thread; mkdcdisc_shim.c runs that
# "thread" as a fiber (Asyncify) instead, so the page needs no SharedArrayBuffer /
# COOP+COEP. Asyncify needs the JS flavour of C++ exceptions.
$(WASM)/mkdcdisc.mjs: $(MK_OBJS) $(BUILD)/shims/mkdcdisc_shim.o $(BUILD)/shims/mkdcdisc_main.o
	@mkdir -p $(@D)
	$(EMXX) -O2 $(MK_EXC) -o $@ $(filter %.o,$^) $(EM_LDFLAGS) -sASYNCIFY=1 \
		-Wl,--wrap=iso_write_opts_new -Wl,--wrap=pthread_cond_wait

# mkdcdisc keeps the whole data track in a std::vector, which tops out at 2GB
# in 32-bit wasm. mkdcdisc64 is the same program built for 64-bit wasm
# (Memory64, needs a recent browser); the page uses it for discs over ~2GB.
MK64_OBJ := $(BUILD)/mkdcdisc64-obj
MK64_OBJS := $(addprefix $(MK64_OBJ)/,$(addsuffix .o,$(MK_CXX_NAMES) $(MK_C_NAMES)))
MK64_SHIMS := $(MK64_OBJ)/shims/mkdcdisc_shim.o $(MK64_OBJ)/shims/mkdcdisc_main.o
M64 := -sMEMORY64=1

$(MK64_OBJ)/shims/%.o: src/%.c
	@mkdir -p $(@D)
	$(EMCC) -O2 $(M64) -c -o $@ $<

$(MK64_OBJ)/shims/%.o: src/%.cpp
	@mkdir -p $(@D)
	$(EMXX) -O2 $(M64) -fexceptions -c -o $@ $<

$(MK64_OBJ)/%.o: $(MKDCDISC_DIR)/.fetched-$(MKDCDISC_REV) $(MK_OBJ)/gen/version.h Makefile
	@mkdir -p $(@D)
	@if [ -f $(MK_SRC)/$*.cpp ]; then \
		echo "$(EMXX) [64] $*.cpp"; $(EMXX) -std=c++17 $(M64) $(MK_EXC) $(MK_CFLAGS) $(if $(filter main,$*),-Dmain=mkdcdisc_main) -c -o $@ $(MK_SRC)/$*.cpp; \
	else \
		echo "$(EMCC) [64] $*.c"; $(EMCC) -std=gnu99 $(M64) $(MK_CFLAGS) -c -o $@ $(MK_SRC)/$*.c; \
	fi

# Its own (64-bit) memory, used for one run: not the worker's shared 32-bit one.
$(WASM)/mkdcdisc64.mjs: $(MK64_OBJS) $(MK64_SHIMS)
	@mkdir -p $(@D)
	$(EMXX) -O2 $(M64) $(MK_EXC) -o $@ $(filter %.o,$^) \
		$(filter-out -sIMPORTED_MEMORY=1 -sMAXIMUM_MEMORY=4GB,$(EM_LDFLAGS)) -sMAXIMUM_MEMORY=16GB -sASYNCIFY=1 \
		-Wl,--wrap=iso_write_opts_new -Wl,--wrap=pthread_cond_wait

# Relink when the flags in this file change. (Kept below the tool rules so
# that the source stays each tool's first prerequisite.)
$(TOOL_MODULES): Makefile

#### Data: manifest (lists from the Makefile), gamefiles, assets, elf ####

# Always regenerated: it embeds the git version and the source archive of HEAD.
$(DATA)/manifest.json: FORCE
	$(NODE) scripts/gen.mjs data $(GAME)

# Self-contained copy of the finished site, ready to upload to any static host.
DIST ?= built-page
dist: all
	rm -rf $(DIST)
	cp -r public $(DIST)

serve: all
	$(NODE) scripts/serve.mjs public 8000

clean:
	rm -rf $(addprefix $(BUILD)/,$(GAMES)) $(BUILD)/pvrtex $(BUILD)/shims $(MK_OBJ) $(MK64_OBJ) \
		$(foreach g,$(GAMES),public/$(g)/wasm public/$(g)/data)

distclean: clean
	rm -rf $(MKDCDISC_DIR)

FORCE:

.PHONY: all game dist serve clean distclean FORCE
