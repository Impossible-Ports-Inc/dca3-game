/*
 * Lets mkdcdisc (and its libisofs) run in single-threaded WebAssembly without
 * touching their sources.
 *
 * libisofs generates the ISO on a writer thread that feeds a ring buffer the
 * caller drains. Here that "thread" is a fiber (a coroutine, via emscripten's
 * Asyncify): pthread_create() only prepares it, and the two sides hand control
 * to each other where real threads would block, i.e. in pthread_cond_wait()
 * (writer: buffer full, reader: buffer empty) and in pthread_join().
 * This keeps the ring buffer small, so the image only exists once in memory,
 * and needs no SharedArrayBuffer / COOP+COEP like real wasm threads would.
 */
#include <emscripten.h>
#include <emscripten/fiber.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <stddef.h>

#define C_STACK_SIZE (2 * 1024 * 1024)
#define ASYNCIFY_STACK_SIZE (4 * 1024 * 1024)

enum { NONE, RUNNING, DONE };

static emscripten_fiber_t main_fiber, writer_fiber;
static void *main_async_stack, *writer_async_stack, *writer_c_stack;
static void *(*writer_func)(void *);
static void *writer_arg;
static int writer_state = NONE;
static int in_writer;

static void writer_entry(void *arg) {
    (void)arg;
    writer_func(writer_arg);
    writer_state = DONE;
    for (;;) /* a fiber's entry function must not return */
        emscripten_fiber_swap(&writer_fiber, &main_fiber);
}

/* Runs the writer until it blocks or finishes. */
static void run_writer(void) {
    in_writer = 1;
    emscripten_fiber_swap(&main_fiber, &writer_fiber);
    in_writer = 0;
}

int pthread_create(pthread_t *thread, const pthread_attr_t *attr,
                   void *(*start_routine)(void *), void *arg) {
    (void)attr;
    if (writer_state == RUNNING) {
        fprintf(stderr, "mkdcdisc (wasm): only one worker thread is supported\n");
        abort();
    }
    if (!main_async_stack) {
        main_async_stack = malloc(ASYNCIFY_STACK_SIZE);
        writer_async_stack = malloc(ASYNCIFY_STACK_SIZE);
        writer_c_stack = malloc(C_STACK_SIZE);
        emscripten_fiber_init_from_current_context(&main_fiber, main_async_stack, ASYNCIFY_STACK_SIZE);
    }
    writer_func = start_routine;
    writer_arg = arg;
    emscripten_fiber_init(&writer_fiber, writer_entry, NULL, writer_c_stack, C_STACK_SIZE,
                          writer_async_stack, ASYNCIFY_STACK_SIZE);
    writer_state = RUNNING;
    if (thread)
        *thread = pthread_self();
    return 0;
}

int pthread_join(pthread_t thread, void **retval) {
    (void)thread;
    while (writer_state == RUNNING)
        run_writer();
    writer_state = NONE;
    if (retval)
        *retval = NULL;
    return 0;
}

/* Callers re-check their condition in a loop, so returning after the other
 * side has had a turn is all that is needed. */
int __wrap_pthread_cond_wait(pthread_cond_t *cond, pthread_mutex_t *mutex) {
    (void)cond;
    (void)mutex;
    if (in_writer) {
        emscripten_fiber_swap(&writer_fiber, &main_fiber);
    } else if (writer_state == RUNNING) {
        run_writer();
    } else {
        fprintf(stderr, "mkdcdisc (wasm): waiting on a condition nobody can signal\n");
        abort();
    }
    return 0;
}

/* A bigger ring buffer than the default 2MB means fewer switches. */
typedef struct iso_write_opts IsoWriteOpts;
int __real_iso_write_opts_new(IsoWriteOpts **opts, int profile);
int iso_write_opts_set_fifo_size(IsoWriteOpts *opts, size_t fifo_size);

int __wrap_iso_write_opts_new(IsoWriteOpts **opts, int profile) {
    int ret = __real_iso_write_opts_new(opts, profile);
    if (ret >= 0)
        iso_write_opts_set_fifo_size(*opts, 16 * 1024 /* 2048-byte blocks: 32MB */);
    return ret;
}

/* When main() is suspended and resumed its return value does not make it back
 * to the JavaScript caller, so it is kept here (see tool-runner.js). */
int mkdcdisc_main_c(int argc, char **argv); /* mkdcdisc_main.cpp */
static int exit_code = -1;

int main(int argc, char **argv) {
    exit_code = mkdcdisc_main_c(argc, argv);
    fflush(stdout);
    fflush(stderr);
    return exit_code;
}

EMSCRIPTEN_KEEPALIVE int tool_exit_code(void) {
    return exit_code;
}
