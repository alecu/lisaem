/*
 * lisa_profileplus.c -- a mock ESProFile with the ProfilePlus extensions, for development builds.
 *
 * Built only when web/Makefile is given PROFILEPLUS=<path to ProfilePlus core/>. It implements the
 * "magic block" hooks that src/storage/profile.c calls when compiled with PROFILE_MAGIC_HOOKS:
 *
 *   - the Cameo/Aphid signature in the spare table (block $FFFFFF, bytes $20-$2F);
 *   - Aphid's $FFFEFD emulator-status block;
 *   - the ProfilePlus blocks ($FFFEF0-$FFFEF2), answered by the portable core (pp_device.c), the
 *     same code the ESP32 firmware runs.
 *
 * Still to come: Aphid's file operations ($FFFEFE), key/value store ($FFFEFF), Selector rescue
 * ($FFFEFC) and IMAGE:/HALT ($FFFFFD).
 *
 * The lisa_pp_* exports below are the JavaScript side's view of the device (js/lisa.js, `lisa.pp`).
 * All state is static, so it is part of the WASM heap and of snapshots.
 */

#include <stdio.h>
#include <string.h>
#include <stdint.h>

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#define LISA_API EMSCRIPTEN_KEEPALIVE
#else
#define LISA_API __attribute__((visibility("default")))
#endif

#include <vars.h>
#include "pp_device.h"

#define PP_BUILTIN_VIA 2      /* the built-in parallel port */

typedef struct pp_info {
    uint32_t hello_count;
    uint16_t drv_ver, os_id, width, height, rowbytes, features;
    uint32_t pointer_count;
    uint16_t px, py;
    uint8_t  buttons, pad[3];
} pp_info;

typedef struct pp_snap {
    uint32_t count;
    uint16_t width, height, rowbytes, frame, chunks, pad;
    uint8_t  fb[PP_SCREEN_MAX_BYTES];
} pp_snap;

static pp_device ppdev;
static int pp_ready;
static pp_info info;
static pp_snap snap;
static char logbuf[8192];
static unsigned log_len;

static void on_hello(void *c, const pp_hello *h)
{
    (void)c;
    info.hello_count++;
    info.drv_ver = h->drv_ver; info.os_id = h->os_id;
    info.width = h->width; info.height = h->height; info.rowbytes = h->rowbytes;
    info.features = h->features;
}

static void on_pointer(void *c, uint16_t x, uint16_t y, uint8_t buttons)
{
    (void)c;
    info.pointer_count++;
    info.px = x; info.py = y; info.buttons = buttons;
}

static void on_screen(void *c, const uint8_t *fb, uint16_t w, uint16_t h, uint16_t rb,
                      uint16_t frame, uint16_t chunks)
{
    uint32_t size = (uint32_t)rb * h;
    (void)c;
    if (size > sizeof snap.fb) return;
    memcpy(snap.fb, fb, size);
    snap.width = w; snap.height = h; snap.rowbytes = rb; snap.frame = frame; snap.chunks = chunks;
    snap.count++;
}

static void on_log(void *c, const char *text, unsigned len)
{
    (void)c;
    if (len > sizeof logbuf - log_len - 1) len = (unsigned)(sizeof logbuf - log_len - 1);
    memcpy(logbuf + log_len, text, len);
    log_len += len;
    if (log_len < sizeof logbuf - 1) logbuf[log_len++] = '\n';
}

static void pp_init_once(void)
{
    static const pp_config cfg = { "LisaEm ProfilePlus mock", 0x00000001,
                                   PP_FEAT_INPUT | PP_FEAT_SCREEN, 500, 20 };
    pp_callbacks cb = { 0, on_hello, on_pointer, on_screen, on_log, 0 };
    if (pp_ready) return;
    pp_dev_init(&ppdev, &cfg, &cb);
    pp_ready = 1;
}

/* Aphid $FFFEFD: emulator status (Cameo/Aphid PROTOCOL.md). */
static void aphid_status(uint8 *buf)
{
    char tmp[64];
    uint32_t secs = (uint32_t)(cpu68k_clocks / ONE_SECOND);
    memset(buf, 0, 532);
    snprintf(tmp, sizeof tmp, "%4u%02u%02u%02u", (unsigned)(secs / 86400 % 10000),
             (unsigned)(secs / 3600 % 24), (unsigned)(secs / 60 % 60), (unsigned)(secs % 60));
    memcpy(buf, tmp, 10);
    snprintf(tmp, sizeof tmp, "%15s", "????????");   /* free space: unknown, as ESProFile reports */
    memcpy(buf + 10, tmp, 15);
    memcpy(buf + 25, "0.00", 4);
    memcpy(buf + 32, "0.00", 4);
    memcpy(buf + 39, "0.00", 4);
    memcpy(buf + 46, "1", 1);
    memcpy(buf + 51, "1", 1);
}

static int magic_read(uint32 block, uint16_t param, uint8 *buf)
{
    pp_init_once();
    if (pp_dev_read(&ppdev, block, param, buf)) return 1;
    if (block == 0x00fffefd) { aphid_status(buf); return 1; }
    return 0;
}

static int magic_write(uint32 block, uint16_t param, uint8 *buf)
{
    pp_init_once();
    return pp_dev_write(&ppdev, block, param, buf);
}

/* ---- hooks called by src/storage/profile.c ------------------------------------------------ */

int profile_magic_read(ProFileType *P, uint32 block, uint8 retry, uint8 spare, uint8 *buf)
{
    if (!P || P->vianum != PP_BUILTIN_VIA) return 0;
    return magic_read(block, (uint16_t)((retry << 8) | spare), buf);
}

int profile_magic_write(ProFileType *P, uint32 block, uint8 retry, uint8 spare, uint8 *buf)
{
    if (!P || P->vianum != PP_BUILTIN_VIA) return 0;
    return magic_write(block, (uint16_t)((retry << 8) | spare), buf);
}

void profile_magic_spare_table(ProFileType *P, uint8 *table)
{
    if (!P || P->vianum != PP_BUILTIN_VIA) return;
    memcpy(table + 0x20, "Cameo/Aphid 0001", 16);   /* "magic block" capability identifier */
}

/* ---- JavaScript API (js/lisa.js `lisa.pp`) -------------------------------------------------- */

LISA_API int lisa_pp_post(int type, const uint8_t *payload, int len)
{
    pp_init_once();
    if (len < 0 || len > 255) return -1;
    return pp_dev_post(&ppdev, (uint8_t)type, payload, (uint8_t)len);
}

LISA_API void lisa_pp_set_flags(int active, int screen)
{
    pp_init_once();
    pp_dev_set_active(&ppdev, active);
    pp_dev_set_screen_wanted(&ppdev, screen);
}

LISA_API int lisa_pp_queued(void) { pp_init_once(); return (int)pp_dev_queued(&ppdev); }
LISA_API const pp_info *lisa_pp_info(void) { return &info; }
LISA_API const pp_snap *lisa_pp_screen(void) { return &snap; }
LISA_API const pp_stats *lisa_pp_stats(void) { pp_init_once(); return &ppdev.stats; }

/* Consume up to max bytes of driver LOG text (one line per message). */
LISA_API int lisa_pp_log_read(uint8_t *dst, int max)
{
    unsigned n = log_len;
    if (max < 0) return 0;
    if (n > (unsigned)max) n = (unsigned)max;
    memcpy(dst, logbuf, n);
    memmove(logbuf, logbuf + n, log_len - n);
    log_len -= n;
    return (int)n;
}

/* Test access: perform a magic-block read or write as if the Lisa had sent it, bypassing the bus.
 * Returns 1 if the block was handled. */
LISA_API int lisa_pp_block(int write, uint32_t block, int param, uint8_t *buf)
{
    return write ? magic_write(block, (uint16_t)param, buf) : magic_read(block, (uint16_t)param, buf);
}
