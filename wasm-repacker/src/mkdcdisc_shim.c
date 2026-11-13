/*
 * Lets mkdcdisc (and its libisofs) run in single-threaded WebAssembly without
 * touching their sources.
 *
 * libisofs generates the ISO on a writer thread that feeds a ring buffer the
 * caller drains. Here pthread_create() simply runs the thread function to
 * completion before returning, and the ring buffer is made large enough to hold
 * the whole image (MKDCDISC_FIFO_BLOCKS, set by the page from the input size),
 * so the writer never has to wait for a reader.
 */
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <stddef.h>

int pthread_create(pthread_t *thread, const pthread_attr_t *attr,
                   void *(*start_routine)(void *), void *arg) {
    (void)attr;
    if (thread)
        *thread = pthread_self();
    start_routine(arg);
    return 0;
}

int pthread_join(pthread_t thread, void **retval) {
    (void)thread;
    if (retval)
        *retval = NULL;
    return 0;
}

typedef struct iso_write_opts IsoWriteOpts;
int __real_iso_write_opts_new(IsoWriteOpts **opts, int profile);
int iso_write_opts_set_fifo_size(IsoWriteOpts *opts, size_t fifo_size);

int __wrap_iso_write_opts_new(IsoWriteOpts **opts, int profile) {
    int ret = __real_iso_write_opts_new(opts, profile);
    if (ret >= 0) {
        const char *env = getenv("MKDCDISC_FIFO_BLOCKS");
        size_t blocks = env ? strtoul(env, NULL, 10) : 0;
        if (blocks < 32 * 1024)
            blocks = 32 * 1024;
        iso_write_opts_set_fifo_size(*opts, blocks);
    }
    return ret;
}

/* With a single thread, waiting on a condition can never end. It would mean the
 * ring buffer above was sized too small: fail loudly instead of hanging. */
int __wrap_pthread_cond_wait(pthread_cond_t *cond, pthread_mutex_t *mutex) {
    (void)cond;
    (void)mutex;
    fprintf(stderr, "mkdcdisc (wasm): image larger than the ISO buffer (MKDCDISC_FIFO_BLOCKS too small)\n");
    abort();
}
