/* SPDX-License-Identifier: GPL-3.0-or-later */
/*
 * u3bench: headless QuickJS runner for the Ultima III Route B Phase 0 measurements.
 *
 *   u3bench [--quiet] SCRIPT.js|SCRIPT.qbc [args...]   run an ES module (source or bytecode) to completion
 *   u3bench --compile SCRIPT.js OUT.qbc                compile a module to bytecode (on the machine that runs it)
 *
 * The script sees a global `__native`, the subset of the real host's bridge the bench needs:
 *   print(s), readFile(path) -> string, now() -> ms (monotonic), args (array), mem() -> {rss, hwm, heap, objects},
 *   gc() -> ms of a full collection, and the bridge probes nop(), text(s), snapshot(Uint16Array) -> sum,
 *   request(id) (the host answers on the next loop turn by calling globalThis.__resolve(id, 65)).
 *
 * After the module is evaluated the host drains the job queue, answers pending requests and drains again, exactly
 * the order the game host's frame loop will use (minus the frame). Timings go to stdout as HOST lines.
 */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include "quickjs.h"

static double now_ms(void)
{
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1000.0 + t.tv_nsec / 1e6;
}

static void proc_mem(long *rss, long *hwm)
{
    char line[256];
    FILE *f = fopen("/proc/self/status", "r");
    *rss = *hwm = 0;
    if (!f)
        return;
    while (fgets(line, sizeof line, f)) {
        if (!strncmp(line, "VmRSS:", 6))
            *rss = atol(line + 6);
        else if (!strncmp(line, "VmHWM:", 6))
            *hwm = atol(line + 6);
    }
    fclose(f);
}

static uint8_t *read_file(const char *path, size_t *len)
{
    FILE *f = fopen(path, "rb");
    if (!f)
        return NULL;
    fseek(f, 0, SEEK_END);
    long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    uint8_t *buf = malloc(n + 1);
    if (fread(buf, 1, n, f) != (size_t)n) {
        free(buf);
        fclose(f);
        return NULL;
    }
    buf[n] = 0;
    fclose(f);
    *len = n;
    return buf;
}

static JSRuntime *rt;
static int quiet;
static int pending_request; /* id of the request waiting for an answer, 0 if none */
static unsigned long long snapshot_sum;

static JSValue n_print(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    const char *s = JS_ToCString(ctx, argv[0]);
    if (s) {
        if (!quiet || !strncmp(s, "BENCH", 5) || !strncmp(s, "STARTUP", 7) || !strncmp(s, "BRIDGE", 6) || !strncmp(s, "VIEW", 4) || !strncmp(s, "SOAK", 4))
            puts(s);
        JS_FreeCString(ctx, s);
    }
    return JS_UNDEFINED;
}

static JSValue n_readFile(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    const char *path = JS_ToCString(ctx, argv[0]);
    size_t len;
    uint8_t *buf = path ? read_file(path, &len) : NULL;
    JSValue r = buf ? JS_NewStringLen(ctx, (const char *)buf, len) : JS_ThrowReferenceError(ctx, "cannot read %s", path);
    free(buf);
    JS_FreeCString(ctx, path);
    return r;
}

static JSValue n_now(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) { return JS_NewFloat64(ctx, now_ms()); }

static JSValue n_mem(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    long rss, hwm;
    JSMemoryUsage u;
    proc_mem(&rss, &hwm);
    JS_ComputeMemoryUsage(rt, &u);
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "rss", JS_NewInt64(ctx, rss));
    JS_SetPropertyStr(ctx, o, "hwm", JS_NewInt64(ctx, hwm));
    JS_SetPropertyStr(ctx, o, "heap", JS_NewInt64(ctx, u.malloc_size));
    JS_SetPropertyStr(ctx, o, "objects", JS_NewInt64(ctx, u.obj_count));
    return o;
}

static JSValue n_gc(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    double t = now_ms();
    JS_RunGC(rt);
    return JS_NewFloat64(ctx, now_ms() - t);
}

static JSValue n_nop(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) { return JS_UNDEFINED; }

static JSValue n_text(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    size_t len;
    const char *s = JS_ToCStringLen(ctx, &len, argv[0]);
    if (s) {
        snapshot_sum += len + (unsigned char)s[0];
        JS_FreeCString(ctx, s);
    }
    return JS_UNDEFINED;
}

/* a typed-array snapshot read in place, as redrawMap's will be */
static JSValue n_snapshot(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    size_t off, len, bpe, bufLen;
    JSValue ab = JS_GetTypedArrayBuffer(ctx, argv[0], &off, &len, &bpe);
    if (JS_IsException(ab))
        return ab;
    uint8_t *p = JS_GetArrayBuffer(ctx, &bufLen, ab);
    const uint16_t *cells = (const uint16_t *)(p + off);
    unsigned sum = 0;
    for (size_t i = 0; i < len / 2; i++)
        sum += cells[i];
    JS_FreeValue(ctx, ab);
    snapshot_sum += sum;
    return JS_NewInt32(ctx, (int32_t)sum);
}

static JSValue n_request(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    int32_t id = 0;
    JS_ToInt32(ctx, &id, argv[0]);
    if (argc > 1 && JS_IsString(argv[1])) { /* a request's payload (menu options as JSON) */
        size_t len;
        const char *s = JS_ToCStringLen(ctx, &len, argv[1]);
        snapshot_sum += len;
        JS_FreeCString(ctx, s);
    }
    pending_request = id;
    return JS_UNDEFINED;
}

static void print_exception(JSContext *ctx, JSValue exc)
{
    const char *s = JS_ToCString(ctx, exc);
    fprintf(stderr, "exception: %s\n", s ? s : "?");
    JS_FreeCString(ctx, s);
    JSValue st = JS_GetPropertyStr(ctx, exc, "stack");
    if (!JS_IsUndefined(st)) {
        s = JS_ToCString(ctx, st);
        fprintf(stderr, "%s\n", s ? s : "");
        JS_FreeCString(ctx, s);
    }
    JS_FreeValue(ctx, st);
}

/* runs queued jobs until none is left; returns the number run, -1 on an uncaught job exception */
static long drain_jobs(void)
{
    long n = 0;
    JSContext *jctx;
    for (;;) {
        int r = JS_ExecutePendingJob(rt, &jctx);
        if (r == 0)
            return n;
        if (r < 0) {
            print_exception(jctx, JS_GetException(jctx));
            return -1;
        }
        n++;
    }
}

static void add_native(JSContext *ctx, int argc, char **argv)
{
    JSValue g = JS_GetGlobalObject(ctx), n = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, n, "print", JS_NewCFunction(ctx, n_print, "print", 1));
    JS_SetPropertyStr(ctx, n, "readFile", JS_NewCFunction(ctx, n_readFile, "readFile", 1));
    JS_SetPropertyStr(ctx, n, "now", JS_NewCFunction(ctx, n_now, "now", 0));
    JS_SetPropertyStr(ctx, n, "mem", JS_NewCFunction(ctx, n_mem, "mem", 0));
    JS_SetPropertyStr(ctx, n, "gc", JS_NewCFunction(ctx, n_gc, "gc", 0));
    JS_SetPropertyStr(ctx, n, "nop", JS_NewCFunction(ctx, n_nop, "nop", 0));
    JS_SetPropertyStr(ctx, n, "text", JS_NewCFunction(ctx, n_text, "text", 1));
    JS_SetPropertyStr(ctx, n, "snapshot", JS_NewCFunction(ctx, n_snapshot, "snapshot", 1));
    JS_SetPropertyStr(ctx, n, "request", JS_NewCFunction(ctx, n_request, "request", 2));
    JSValue a = JS_NewArray(ctx);
    for (int i = 0; i < argc; i++)
        JS_SetPropertyUint32(ctx, a, i, JS_NewString(ctx, argv[i]));
    JS_SetPropertyStr(ctx, n, "args", a);
    JS_SetPropertyStr(ctx, g, "__native", n);
    JS_FreeValue(ctx, g);
}

static int ends_with(const char *s, const char *e)
{
    size_t a = strlen(s), b = strlen(e);
    return a >= b && !strcmp(s + a - b, e);
}

int main(int argc, char **argv)
{
    int a = 1;
    if (a < argc && !strcmp(argv[a], "--quiet")) {
        quiet = 1;
        a++;
    }
    int compile = a < argc && !strcmp(argv[a], "--compile");
    if (compile)
        a++;
    if (a >= argc) {
        fprintf(stderr, "usage: u3bench [--quiet] [--compile] SCRIPT [args|OUT]\n");
        return 2;
    }
    const char *script = argv[a++];

    double t0 = now_ms();
    rt = JS_NewRuntime();
    JS_SetMaxStackSize(rt, 4 << 20);
    JSContext *ctx = JS_NewContext(rt);
    add_native(ctx, argc - a, argv + a);
    double t1 = now_ms();

    size_t len;
    uint8_t *buf = read_file(script, &len);
    if (!buf) {
        fprintf(stderr, "cannot read %s\n", script);
        return 2;
    }
    double t2 = now_ms();
    JSValue fn;
    if (ends_with(script, ".qbc")) {
        fn = JS_ReadObject(ctx, buf, len, JS_READ_OBJ_BYTECODE);
        if (!JS_IsException(fn) && JS_ResolveModule(ctx, fn) < 0) {
            JS_FreeValue(ctx, fn);
            fn = JS_EXCEPTION;
        }
    }
    else {
        fn = JS_Eval(ctx, (const char *)buf, len, script, JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY);
    }
    double t3 = now_ms();
    if (JS_IsException(fn)) {
        print_exception(ctx, JS_GetException(ctx));
        return 1;
    }

    if (compile) {
        size_t outLen;
        uint8_t *out = JS_WriteObject(ctx, &outLen, fn, JS_WRITE_OBJ_BYTECODE);
        FILE *f = fopen(argv[a], "wb");
        if (!out || !f || fwrite(out, 1, outLen, f) != outLen) {
            fprintf(stderr, "cannot write %s\n", argv[a]);
            return 1;
        }
        fclose(f);
        printf("HOST compiled %s: %zu bytes of source -> %zu bytes of bytecode in %.1f ms\n", script, len, outLen, t3 - t2);
        return 0;
    }

    JSValue result = JS_EvalFunction(ctx, fn);
    if (JS_IsException(result)) {
        print_exception(ctx, JS_GetException(ctx));
        return 1;
    }
    long jobs = 0, answered = 0;
    for (;;) {
        long n = drain_jobs();
        if (n < 0)
            return 1;
        jobs += n;
        if (!pending_request)
            break;
        /* the frame loop's step 2: the widget has its answer */
        int id = pending_request;
        pending_request = 0;
        JSValue g = JS_GetGlobalObject(ctx), res = JS_GetPropertyStr(ctx, g, "__resolve");
        JSValue args[2] = { JS_NewInt32(ctx, id), JS_NewInt32(ctx, 65) };
        JSValue r = JS_Call(ctx, res, JS_UNDEFINED, 2, args);
        if (JS_IsException(r)) {
            print_exception(ctx, JS_GetException(ctx));
            return 1;
        }
        JS_FreeValue(ctx, r);
        JS_FreeValue(ctx, res);
        JS_FreeValue(ctx, g);
        answered++;
    }
    double t4 = now_ms();

    int rc = 0;
    if (JS_IsObject(result) && JS_PromiseState(ctx, result) == JS_PROMISE_REJECTED) {
        print_exception(ctx, JS_PromiseResult(ctx, result));
        rc = 1;
    }
    else if (JS_IsObject(result) && JS_PromiseState(ctx, result) == JS_PROMISE_PENDING) {
        fprintf(stderr, "module still pending after the job queue ran dry\n");
        rc = 1;
    }
    JS_FreeValue(ctx, result);

    /* process.exitCode, as the fuzzer sets it */
    JSValue g = JS_GetGlobalObject(ctx), proc = JS_GetPropertyStr(ctx, g, "process");
    if (JS_IsObject(proc)) {
        int32_t code = 0;
        JSValue c = JS_GetPropertyStr(ctx, proc, "exitCode");
        JS_ToInt32(ctx, &code, c);
        JS_FreeValue(ctx, c);
        if (code)
            rc = code;
    }
    JS_FreeValue(ctx, proc);
    JS_FreeValue(ctx, g);

    long rss, hwm;
    proc_mem(&rss, &hwm);
    printf("HOST runtime_ms %.1f load_ms %.1f compile_ms %.1f run_ms %.1f jobs %ld requests %ld rss_kb %ld hwm_kb %ld exit %d\n",
           t1 - t0, t2 - t1, t3 - t2, t4 - t3, jobs, answered, rss, hwm, rc);
    fflush(stdout);
    /* (no teardown: the process exits; freeing a large heap would only add time) */
    return rc;
}
