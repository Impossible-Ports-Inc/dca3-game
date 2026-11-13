/*
 * texconv runs the PVR encoder with system("../vendor/pvrtex/pvrtex -i a.tga -o a.pvr ...").
 * There are no processes in WebAssembly, so pvrtex is linked into texconv.wasm
 * (its main() renamed to pvrtex_main) and this system() replacement calls it.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int pvrtex_main(int argc, char **argv);

int system(const char *command) {
    char *argv[64];
    int argc = 0;

    if (!command)
        return 1; /* a command processor is "available" */

    char *cmd = strdup(command);
    for (char *tok = strtok(cmd, " \t"); tok && argc < 63; tok = strtok(NULL, " \t"))
        argv[argc++] = tok;
    argv[argc] = NULL;

    int rv = 127;
    if (argc > 0) {
        const char *base = strrchr(argv[0], '/');
        base = base ? base + 1 : argv[0];
        if (strcmp(base, "pvrtex") == 0) {
            rv = pvrtex_main(argc, argv);
        } else {
            fprintf(stderr, "system(): unsupported command in wasm build: %s\n", command);
        }
    }
    fflush(stdout);
    fflush(stderr);
    free(cmd);
    return rv;
}
