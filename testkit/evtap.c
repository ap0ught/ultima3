/* SPDX-License-Identifier: GPL-3.0-or-later */
/*
 * evtap: press RG35XX pad buttons through the kernel, for tests: each argument CODE[:MS] writes a press (EV_KEY 1 +
 * SYN), holds it MS milliseconds (default 80), releases it and waits 400 ms. Any reader of the device, SDL included,
 * sees exactly what a thumb would have produced.
 *   evtap /dev/input/event1 545 304:120 305      (d-pad down, A held 120 ms, B)
 * Codes on the RG35XX: A 304 (right face button), B 305 (bottom), X 307, Y 308, SELECT 314, START 315, MENU 316,
 * d-pad 544 up, 545 down, 546 left, 547 right.  "sleep:MS" waits.
 */
#include <fcntl.h>
#include <linux/input.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <unistd.h>

static void emit(int fd, int type, int code, int value)
{
    struct input_event e;
    memset(&e, 0, sizeof e);
    gettimeofday(&e.time, NULL);
    e.type = type;
    e.code = code;
    e.value = value;
    if (write(fd, &e, sizeof e) != sizeof e)
        perror("evtap: write");
}

int main(int argc, char **argv)
{
    if (argc < 3) {
        fprintf(stderr, "usage: evtap DEVICE CODE[:MS]... | sleep:MS\n");
        return 2;
    }
    int fd = open(argv[1], O_WRONLY);
    if (fd < 0) {
        perror(argv[1]);
        return 1;
    }
    for (int i = 2; i < argc; i++) {
        if (!strncmp(argv[i], "sleep:", 6)) {
            usleep(atoi(argv[i] + 6) * 1000);
            continue;
        }
        int code = atoi(argv[i]);
        char *ms = strchr(argv[i], ':');
        int hold = ms ? atoi(ms + 1) : 80;
        emit(fd, EV_KEY, code, 1);
        emit(fd, EV_SYN, SYN_REPORT, 0);
        usleep(hold * 1000);
        emit(fd, EV_KEY, code, 0);
        emit(fd, EV_SYN, SYN_REPORT, 0);
        usleep(400 * 1000);
    }
    close(fd);
    return 0;
}
