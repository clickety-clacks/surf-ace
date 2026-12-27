/*
 * Surf Ace appliance proof client. Colors, pointer and keyboard logs give
 * independent observations of the Wayland surfaces that actually received the
 * frame/input.
 */
#define _POSIX_C_SOURCE 200809L
#include <poll.h>
#include <stdint.h>
#include <stdbool.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>
#include <wayland-client.h>
#include "xdg-shell-client-protocol.h"

struct window {
    struct wl_surface *surface;
    struct xdg_surface *xdg_surface;
    struct xdg_toplevel *toplevel;
    const char *name;
    uint32_t color;
    int32_t width;
    int32_t height;
};

static struct wl_compositor *compositor;
static struct wl_shm *shm;
static struct xdg_wm_base *shell;
static struct wl_surface *pointer_surface;
static struct window primary, accessory, second;

// Movement and scrolling are recorded only on request.
static FILE *motion_record(void) {
    const char *path = getenv("SURF_ACE_PROOF_EVENTS");
    return path && getenv("SURF_ACE_PROOF_MOTION") && pointer_surface == primary.surface ? fopen(path, "a") : NULL;
}
static void record_motion(wl_fixed_t x, wl_fixed_t y) {
    FILE *events = motion_record();
    if (!events) return;
    fprintf(events, "primary motion %.0f %.0f\n", wl_fixed_to_double(x), wl_fixed_to_double(y));
    fclose(events);
}
static void pointer_enter(void *data, struct wl_pointer *pointer, uint32_t serial,
                          struct wl_surface *surface, wl_fixed_t x, wl_fixed_t y) {
    pointer_surface = surface;
    record_motion(x, y);
}
static void pointer_leave(void *data, struct wl_pointer *pointer, uint32_t serial,
                          struct wl_surface *surface) {
    pointer_surface = NULL;
}
static void pointer_motion(void *data, struct wl_pointer *pointer, uint32_t time,
                           wl_fixed_t x, wl_fixed_t y) {
    record_motion(x, y);
}
static void pointer_button(void *data, struct wl_pointer *pointer, uint32_t serial,
                           uint32_t time, uint32_t button, uint32_t state) {
    if (pointer_surface) {
        const char *path = getenv("SURF_ACE_PROOF_EVENTS");
        FILE *events = path ? fopen(path, "a") : stdout;
        if (!events) return;
        fprintf(events, "%s %s %u\n", pointer_surface == accessory.surface ? "accessory" :
                pointer_surface == second.surface ? "second" : "primary",
                state == WL_POINTER_BUTTON_STATE_PRESSED ? "pressed" : "released", button);
        if (path) fclose(events);
        else fflush(events);
    }
}
static void pointer_axis(void *data, struct wl_pointer *pointer, uint32_t time,
                         uint32_t axis, wl_fixed_t value) {
    FILE *events = motion_record();
    if (!events) return;
    fprintf(events, "primary axis %.0f\n", wl_fixed_to_double(value));
    fclose(events);
}
static const struct wl_pointer_listener pointer_events = {
    .enter = pointer_enter, .leave = pointer_leave, .motion = pointer_motion,
    .button = pointer_button, .axis = pointer_axis,
};

// Keyboard focus and keys are recorded, on request, to their own log so the
// pointer logs keep their exact sequences.
static const char *surface_name(struct wl_surface *surface) {
    return surface == accessory.surface ? "accessory" : surface == second.surface ? "second" :
           surface == primary.surface ? "primary" : "other";
}
static void record_keyboard(const char *line, struct wl_surface *surface, uint32_t key, bool with_key) {
    const char *path = getenv("SURF_ACE_PROOF_KEYS");
    FILE *events = path ? fopen(path, "a") : NULL;
    if (!events) return;
    if (with_key) fprintf(events, "%s %u\n", line, key);
    else fprintf(events, "%s %s\n", surface_name(surface), line);
    fclose(events);
}
static struct wl_surface *keyboard_surface;
static void keyboard_keymap(void *data, struct wl_keyboard *keyboard, uint32_t format, int32_t fd, uint32_t size) {
    close(fd);
}
static void keyboard_enter(void *data, struct wl_keyboard *keyboard, uint32_t serial,
                           struct wl_surface *surface, struct wl_array *keys) {
    keyboard_surface = surface;
    record_keyboard("keyboard enter", surface, 0, false);
}
static void keyboard_leave(void *data, struct wl_keyboard *keyboard, uint32_t serial, struct wl_surface *surface) {
    record_keyboard("keyboard leave", surface, 0, false);
    if (keyboard_surface == surface) keyboard_surface = NULL;
}
static void keyboard_key(void *data, struct wl_keyboard *keyboard, uint32_t serial, uint32_t time,
                         uint32_t key, uint32_t state) {
    char line[64];
    snprintf(line, sizeof(line), "%s key %s", surface_name(keyboard_surface),
             state == WL_KEYBOARD_KEY_STATE_PRESSED ? "pressed" : "released");
    record_keyboard(line, keyboard_surface, key, true);
}
static void keyboard_modifiers(void *data, struct wl_keyboard *keyboard, uint32_t serial, uint32_t depressed,
                               uint32_t latched, uint32_t locked, uint32_t group) {}
static const struct wl_keyboard_listener keyboard_events = {
    .keymap = keyboard_keymap, .enter = keyboard_enter, .leave = keyboard_leave,
    .key = keyboard_key, .modifiers = keyboard_modifiers,
};
static struct wl_keyboard *keyboard;

static void seat_capabilities(void *data, struct wl_seat *seat, uint32_t capabilities) {
    if ((capabilities & WL_SEAT_CAPABILITY_POINTER) && !wl_seat_get_user_data(seat)) {
        struct wl_pointer *pointer = wl_seat_get_pointer(seat);
        wl_seat_set_user_data(seat, pointer);
        wl_pointer_add_listener(pointer, &pointer_events, NULL);
    }
    if ((capabilities & WL_SEAT_CAPABILITY_KEYBOARD) && !keyboard && getenv("SURF_ACE_PROOF_KEYS")) {
        keyboard = wl_seat_get_keyboard(seat);
        wl_keyboard_add_listener(keyboard, &keyboard_events, NULL);
    }
}
static void seat_name(void *data, struct wl_seat *seat, const char *name) {}
static const struct wl_seat_listener seat_events = {
    .capabilities = seat_capabilities, .name = seat_name,
};

static void ping(void *data, struct xdg_wm_base *base, uint32_t serial) {
    xdg_wm_base_pong(base, serial);
}
static const struct xdg_wm_base_listener shell_events = { .ping = ping };

static void global(void *data, struct wl_registry *registry, uint32_t name,
                   const char *interface, uint32_t version) {
    if (!strcmp(interface, wl_compositor_interface.name))
        compositor = wl_registry_bind(registry, name, &wl_compositor_interface, 1);
    else if (!strcmp(interface, wl_shm_interface.name))
        shm = wl_registry_bind(registry, name, &wl_shm_interface, 1);
    else if (!strcmp(interface, xdg_wm_base_interface.name)) {
        shell = wl_registry_bind(registry, name, &xdg_wm_base_interface, 1);
        xdg_wm_base_add_listener(shell, &shell_events, NULL);
    } else if (!strcmp(interface, wl_seat_interface.name)) {
        struct wl_seat *seat = wl_registry_bind(registry, name, &wl_seat_interface, 1);
        wl_seat_add_listener(seat, &seat_events, NULL);
    }
}
static void global_remove(void *data, struct wl_registry *registry, uint32_t name) {}
static const struct wl_registry_listener registry_events = {
    .global = global, .global_remove = global_remove,
};

static void release(void *pixels, struct wl_buffer *buffer) {
    wl_buffer_destroy(buffer);
}
static const struct wl_buffer_listener buffer_events = { .release = release };

static void paint_window(struct window *window) {
    size_t pixel_count = (size_t)window->width * (size_t)window->height;
    size_t bytes = pixel_count * sizeof(uint32_t);
    FILE *file = tmpfile();
    if (!file || ftruncate(fileno(file), bytes)) {
        perror("create proof buffer");
        exit(1);
    }
    uint32_t *pixels = mmap(NULL, bytes, PROT_READ | PROT_WRITE, MAP_SHARED, fileno(file), 0);
    if (pixels == MAP_FAILED) {
        perror("map proof buffer");
        exit(1);
    }
    const bool keep_sibling = window == &primary && getenv("SURF_ACE_PROOF_FIXED_SIBLING");
    for (int32_t y = 0; y < window->height; ++y) {
        for (int32_t x = 0; x < window->width; ++x) {
            pixels[(size_t)y * (size_t)window->width + (size_t)x] =
                keep_sibling && x >= window->width * 7 / 8 ? 0x183c90 : window->color;
        }
    }
    struct wl_shm_pool *pool = wl_shm_create_pool(shm, fileno(file), bytes);
    struct wl_buffer *buffer = wl_shm_pool_create_buffer(
        pool, 0, window->width, window->height, window->width * 4, WL_SHM_FORMAT_XRGB8888);
    wl_buffer_add_listener(buffer, &buffer_events, NULL);
    wl_surface_attach(window->surface, buffer, 0, 0);
    wl_surface_damage(window->surface, 0, 0, window->width, window->height);
    wl_surface_commit(window->surface);
    wl_shm_pool_destroy(pool);
    munmap(pixels, bytes);
    fclose(file);
}
static void surface_configure(void *data, struct xdg_surface *surface, uint32_t serial) {
    xdg_surface_ack_configure(surface, serial);
    paint_window(data);
}
static const struct xdg_surface_listener surface_events = { .configure = surface_configure };

static void toplevel_configure(void *data, struct xdg_toplevel *toplevel,
                               int32_t width, int32_t height, struct wl_array *states) {
    struct window *window = data;
    if (width > 0) window->width = width;
    if (height > 0) window->height = height;
}
static void toplevel_close(void *data, struct xdg_toplevel *toplevel) {
    exit(0);
}
static const struct xdg_toplevel_listener toplevel_events = {
    .configure = toplevel_configure, .close = toplevel_close,
};

static void create_window(struct window *window, const char *app_id, const char *title, struct xdg_toplevel *parent) {
    window->surface = wl_compositor_create_surface(compositor);
    window->xdg_surface = xdg_wm_base_get_xdg_surface(shell, window->surface);
    xdg_surface_add_listener(window->xdg_surface, &surface_events, window);
    window->toplevel = xdg_surface_get_toplevel(window->xdg_surface);
    xdg_toplevel_add_listener(window->toplevel, &toplevel_events, window);
    xdg_toplevel_set_app_id(window->toplevel, app_id);
    xdg_toplevel_set_title(window->toplevel, title);
    if (parent) xdg_toplevel_set_parent(window->toplevel, parent);
    wl_surface_commit(window->surface);
}

static bool await_attachment_release(const char *ready, const char *release_path) {
    FILE *marker = fopen(ready, "w");
    if (!marker) {
        perror("open native fixture readiness marker");
        return false;
    }
    fprintf(marker, "%ld\n", (long)getpid());
    if (fclose(marker) != 0) return false;
    while (access(release_path, F_OK) != 0) {
        if (errno != ENOENT) {
            perror("check native fixture release");
            return false;
        }
        poll(NULL, 0, 40);
    }
    return true;
}

int main(int argc, char **argv) {
    if (argc < 2) return 2;
    const bool held_attachment = argc == 5 && strcmp(argv[2], "--hold-attachment") == 0;
    if (held_attachment && !await_attachment_release(argv[3], argv[4])) return 1;
    struct wl_display *display = wl_display_connect(NULL);
    if (!display) {
        perror("connect proof client to Wayland");
        return 1;
    }
    struct wl_registry *registry = wl_display_get_registry(display);
    wl_registry_add_listener(registry, &registry_events, NULL);
    if (wl_display_roundtrip(display) < 0 || !compositor || !shm || !shell)
        return 1;
    primary = (struct window){ .name = "primary", .color = 0x183c90, .width = 320, .height = 240 };
    const char *first_title = getenv("SURF_ACE_PROOF_FIRST_TITLE");
    create_window(&primary, argv[1], first_title ? first_title : primary.name, NULL);
    const char *second_title = getenv("SURF_ACE_PROOF_SECOND_TITLE");
    const char *second_ready = getenv("SURF_ACE_PROOF_SECOND_READY");
    if (second_title && !second_ready) {
        second = (struct window){ .name = "second", .color = 0x28a563, .width = 320, .height = 240 };
        create_window(&second, argv[1], second_title, NULL);
    }
    if (argc > 2 && !held_attachment) {
        accessory = (struct window){ .name = "accessory", .color = 0xcf481c, .width = 180, .height = 120 };
        create_window(&accessory, argv[1], accessory.name, primary.toplevel);
    }
    const char *color_file = getenv("SURF_ACE_PROOF_COLOR_FILE");
    const char *title_file = getenv("SURF_ACE_PROOF_TITLE_FILE");
    if (!color_file && !title_file && !second_ready) {
        while (wl_display_dispatch(display) >= 0) {}
        return 0;
    }
    char previous_title[256] = "";
    struct pollfd events = { .fd = wl_display_get_fd(display), .events = POLLIN };
    while (wl_display_flush(display) >= 0 && poll(&events, 1, 40) >= 0) {
        if (events.revents && wl_display_dispatch(display) < 0) break;
        if (second_title && second_ready && !second.surface && access(second_ready, F_OK) == 0) {
            second = (struct window){ .name = "second", .color = 0x28a563, .width = 320, .height = 240 };
            create_window(&second, argv[1], second_title, NULL);
        }
        if (title_file) {
            FILE *title = fopen(title_file, "r");
            char next_title[256];
            if (title && fgets(next_title, sizeof(next_title), title)) {
                next_title[strcspn(next_title, "\r\n")] = '\0';
                if (strcmp(previous_title, next_title)) {
                    xdg_toplevel_set_title(primary.toplevel, next_title);
                    strcpy(previous_title, next_title);
                    wl_surface_commit(primary.surface);
                }
            }
            if (title) fclose(title);
        }
        if (!color_file) continue;
        FILE *color = fopen(color_file, "r");
        if (!color) continue;
        unsigned int next;
        if (fscanf(color, "%x", &next) == 1 && next != primary.color) {
            primary.color = next;
            paint_window(&primary);
        }
        fclose(color);
    }
    return 0;
}
