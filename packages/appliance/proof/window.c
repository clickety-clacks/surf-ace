/*
 * Surf Ace appliance proof client. Colors and pointer logs give independent
 * observations of the Wayland surfaces that actually received the frame/input.
 */
#define _POSIX_C_SOURCE 200809L
#include <stdint.h>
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
static struct window primary, accessory;

static void pointer_enter(void *data, struct wl_pointer *pointer, uint32_t serial,
                          struct wl_surface *surface, wl_fixed_t x, wl_fixed_t y) {
    pointer_surface = surface;
}
static void pointer_leave(void *data, struct wl_pointer *pointer, uint32_t serial,
                          struct wl_surface *surface) {
    pointer_surface = NULL;
}
static void pointer_motion(void *data, struct wl_pointer *pointer, uint32_t time,
                           wl_fixed_t x, wl_fixed_t y) {}
static void pointer_button(void *data, struct wl_pointer *pointer, uint32_t serial,
                           uint32_t time, uint32_t button, uint32_t state) {
    if (pointer_surface) {
        const char *path = getenv("SURF_ACE_PROOF_EVENTS");
        FILE *events = path ? fopen(path, "a") : stdout;
        if (!events) return;
        fprintf(events, "%s %s %u\n", pointer_surface == accessory.surface ? "accessory" : "primary",
                state == WL_POINTER_BUTTON_STATE_PRESSED ? "pressed" : "released", button);
        if (path) fclose(events);
        else fflush(events);
    }
}
static void pointer_axis(void *data, struct wl_pointer *pointer, uint32_t time,
                         uint32_t axis, wl_fixed_t value) {}
static const struct wl_pointer_listener pointer_events = {
    .enter = pointer_enter, .leave = pointer_leave, .motion = pointer_motion,
    .button = pointer_button, .axis = pointer_axis,
};

static void seat_capabilities(void *data, struct wl_seat *seat, uint32_t capabilities) {
    if ((capabilities & WL_SEAT_CAPABILITY_POINTER) && !wl_seat_get_user_data(seat)) {
        struct wl_pointer *pointer = wl_seat_get_pointer(seat);
        wl_seat_set_user_data(seat, pointer);
        wl_pointer_add_listener(pointer, &pointer_events, NULL);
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

static void surface_configure(void *data, struct xdg_surface *surface, uint32_t serial) {
    struct window *window = data;
    xdg_surface_ack_configure(surface, serial);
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
    for (size_t i = 0; i < pixel_count; ++i)
        pixels[i] = window->color;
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

static void create_window(struct window *window, const char *app_id, struct xdg_toplevel *parent) {
    window->surface = wl_compositor_create_surface(compositor);
    window->xdg_surface = xdg_wm_base_get_xdg_surface(shell, window->surface);
    xdg_surface_add_listener(window->xdg_surface, &surface_events, window);
    window->toplevel = xdg_surface_get_toplevel(window->xdg_surface);
    xdg_toplevel_add_listener(window->toplevel, &toplevel_events, window);
    xdg_toplevel_set_app_id(window->toplevel, app_id);
    xdg_toplevel_set_title(window->toplevel, window->name);
    if (parent) xdg_toplevel_set_parent(window->toplevel, parent);
    wl_surface_commit(window->surface);
}

int main(int argc, char **argv) {
    if (argc < 2) return 2;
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
    create_window(&primary, argv[1], NULL);
    if (argc > 2) {
        accessory = (struct window){ .name = "accessory", .color = 0xcf481c, .width = 180, .height = 120 };
        create_window(&accessory, argv[1], primary.toplevel);
    }
    while (wl_display_dispatch(display) >= 0) {}
    return 0;
}
