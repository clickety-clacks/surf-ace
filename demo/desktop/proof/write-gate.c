// Linux exercise only. Pause a selected commit at its atomic rename.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int rename(const char *from, const char *to)
{
    int (*real_rename)(const char *, const char *) = dlsym(RTLD_NEXT, "rename");
    const char *gate = getenv("SURF_ACE_DEMO_PROOF_WRITE_GATE");
    const char *basename = strrchr(to, '/');
    if (gate && basename && strcmp(basename, "/installation.json") == 0) {
        char armed[PATH_MAX], reached[PATH_MAX], release[PATH_MAX], expected[PATH_MAX];
        snprintf(armed, sizeof armed, "%s/armed", gate);
        snprintf(reached, sizeof reached, "%s/reached", gate);
        snprintf(release, sizeof release, "%s/release", gate);
        FILE *file = fopen(armed, "r");
        if (file) {
            int matches = fgets(expected, sizeof expected, file) && strcmp(expected, to) == 0;
            fclose(file);
            if (matches && unlink(armed) == 0) {
                int signal = open(reached, O_WRONLY | O_CREAT, 0600);
                if (signal == -1) return -1;
                close(signal);
                int permit = open(release, O_RDONLY);
                if (permit == -1) return -1;
                char byte;
                ssize_t size = read(permit, &byte, 1);
                close(permit);
                if (size != 1) {
                    errno = EIO;
                    return -1;
                }
            }
        }
    }
    return real_rename(from, to);
}
