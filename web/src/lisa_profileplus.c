/*
 * lisa_profileplus.c -- a mock ESProFile with the ProfilePlus extensions, for development builds.
 *
 * Built only when web/Makefile is given PROFILEPLUS=<path to ProfilePlus core/>. It implements the
 * "magic block" hooks that src/storage/profile.c calls when compiled with PROFILE_MAGIC_HOOKS:
 *
 *   - the ProfilePlus blocks ($FFFEF0-$FFFEF2), answered by the portable core (pp_device.c), the
 *     same code the ESP32 firmware runs;
 *   - the Cameo/Aphid set (core/aphid/pp_aphid.c): the spare-table signature, $FFFEFC rescue,
 *     $FFFEFD status, $FFFEFE file listing and operations, the $FFFEFF key/value store, and
 *     HALT / IMAGE: on $FFFFFD. Only once an "SD card" is attached (lisa.pp.sdMount, which uses
 *     /sd): a ProFile mounted the ordinary way stays an ordinary ProFile.
 *
 * The lisa_pp_* exports below are the JavaScript side's view of the device (js/lisa.js, `lisa.pp`).
 * All state is static, so it is part of the WASM heap and of snapshots. Files on the "SD card"
 * live in Emscripten's file system, which snapshots do not capture.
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
#include "aphid/pp_aphid.h"
#include "synergy/pp_synergy.h"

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

static pp_syn syn;                 /* the Synergy client (lisa.pp.connectSynergy) */
static int syn_ready;
static uint8_t syn_tx[16384];      /* bytes for the server, collected until JS sends them */
static unsigned syn_tx_len;

static pp_aphid aphid;
static int aphid_ready;
static int aphid_enabled;          /* an SD card is attached: answer as a Cameo/Aphid */
static uint32_t aphid_listed;      /* bit n: the Lisa read listing entry n (n < 32) */

/* ---- ProfilePlus device ----------------------------------------------------------------------- */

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
    pp_syn_set_pointer(&syn, x, y);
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

/* ---- Cameo/Aphid ------------------------------------------------------------------------------ */

static int aphid_switch(void *c, const char *path)
{
    ProFileType *P = via[PP_BUILTIN_VIA].ProFile;
    (void)c;
    if (!P) return -1;
    if (P->DC42.close_image) P->DC42.close_image(&P->DC42);
    memset(&P->DC42, 0, sizeof P->DC42);
    return profile_mount((char *)path, P);
}

static void aphid_halt(void *c)
{
    (void)c;
    profile_power &= ~(1 << (PP_BUILTIN_VIA - 2));   /* the drive stops answering */
}

static uint32_t aphid_uptime(void *c)
{
    (void)c;
    return (uint32_t)(cpu68k_clocks / ONE_SECOND);
}

static void aphid_init_once(void)
{
    pp_aphid_callbacks cb = { 0, aphid_switch, aphid_halt, aphid_uptime };
    if (aphid_ready) return;
    pp_aphid_init(&aphid, "/sd", "profile.image", &cb);
    aphid_ready = 1;
}

/* ---- hooks called by src/storage/profile.c ------------------------------------------------ */

static int magic_read(uint32 block, uint16_t param, uint8 *buf)
{
    pp_init_once();
    if (pp_dev_read(&ppdev, block, param, buf)) return 1;
    if (!aphid_enabled) return 0;
    aphid_init_once();
    if (block == PP_APHID_BLK_FILES && param < 32) aphid_listed |= 1u << param;
    return pp_aphid_read(&aphid, block, param, buf);
}

static int magic_write(uint32 block, uint16_t param, uint8 *buf)
{
    pp_init_once();
    if (pp_dev_write(&ppdev, block, param, buf)) return 1;
    if (!aphid_enabled) return 0;
    aphid_init_once();
    return pp_aphid_write(&aphid, block, param, buf);
}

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
    if (!P || P->vianum != PP_BUILTIN_VIA || !aphid_enabled) return;
    pp_aphid_spare_signature(table);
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

/* Attach an "SD card": `dir`, with `image` (a file in it) the image in use. From now on the
 * drive answers as a Cameo/Aphid. */
LISA_API void lisa_pp_sd_root(const char *dir, const char *image)
{
    pp_aphid_callbacks cb = { 0, aphid_switch, aphid_halt, aphid_uptime };
    pp_aphid_init(&aphid, dir, image, &cb);
    aphid_ready = 1;
    aphid_enabled = 1;
    aphid_listed = 0;
}

/* Files on the "SD card" changed outside the device: give the listing a new nonce. */
LISA_API void lisa_pp_sd_touch(void) { aphid_init_once(); pp_aphid_touch(&aphid); }
LISA_API const char *lisa_pp_sd_current(void) { aphid_init_once(); return aphid.current; }
LISA_API const pp_aphid_stats *lisa_pp_aphid_stats(void) { aphid_init_once(); return &aphid.stats; }
LISA_API uint32_t lisa_pp_aphid_listed(void) { return aphid_listed; }
LISA_API int lisa_pp_drive_powered(void) { return (profile_power >> (PP_BUILTIN_VIA - 2)) & 1; }

/* ---- the Synergy client (js/lisa.js connectSynergy: bytes go through a WebSocket relay) ---------- */

static void syn_send(void *c, const uint8_t *data, unsigned len)
{
    (void)c;
    if (syn_tx_len + len > sizeof syn_tx) len = (unsigned)(sizeof syn_tx - syn_tx_len);   /* never happens */
    memcpy(syn_tx + syn_tx_len, data, len);
    syn_tx_len += len;
}

/* A new connection to a Synergy server; `name` is this screen's name in the server's layout. */
LISA_API void lisa_pp_syn_connect(const char *name, uint32_t now_ms)
{
    pp_init_once();
    if (syn_ready) pp_syn_disconnect(&syn);
    pp_syn_init(&syn, &ppdev, name, 720, 364, syn_send, 0);
    pp_syn_set_pointer(&syn, info.px, info.py);
    syn_ready = 1;
    syn_tx_len = 0;
    pp_syn_connect(&syn, now_ms);
}

/* Bytes from the server; -1 means close the connection. */
LISA_API int lisa_pp_syn_rx(const uint8_t *data, int len, uint32_t now_ms)
{
    if (!syn_ready || len < 0) return -1;
    syn.now_ms = now_ms;
    return pp_syn_rx(&syn, data, (unsigned)len);
}

LISA_API int lisa_pp_syn_tick(uint32_t now_ms) { return syn_ready ? pp_syn_tick(&syn, now_ms) : 0; }
LISA_API void lisa_pp_syn_disconnect(void) { if (syn_ready) pp_syn_disconnect(&syn); }
LISA_API int lisa_pp_syn_state(void) { return syn_ready ? syn.state : PP_SYN_CLOSED; }
LISA_API const char *lisa_pp_syn_error(void) { return syn.error; }
LISA_API const char *lisa_pp_syn_proto(void) { return syn.proto; }
LISA_API const pp_syn_stats *lisa_pp_syn_stats(void) { return &syn.stats; }

/* Take up to max bytes waiting for the server. */
LISA_API int lisa_pp_syn_tx(uint8_t *dst, int max)
{
    unsigned n = syn_tx_len;
    if (max < 0) return 0;
    if (n > (unsigned)max) n = (unsigned)max;
    memcpy(dst, syn_tx, n);
    memmove(syn_tx, syn_tx + n, syn_tx_len - n);
    syn_tx_len -= n;
    return (int)n;
}
