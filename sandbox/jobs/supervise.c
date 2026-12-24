// A loadable builtin lets an already initialized Bash continue after BASH_ENV,
// including login profile state, option flags, positional parameters and stdin.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <sys/pidfd.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

// Linux 6.10 and later, including guests with older libc headers.
#ifndef F_DUPFD_QUERY
#define F_DUPFD_QUERY 1027
#endif

// Bash 5 loadable builtin ABI (builtins.h). The guest ships Bash without headers.
extern pid_t dollar_dollar_pid, shell_pgrp, last_made_pid;
extern void set_ppid(void);

// A Linux 6.9+ group pidfd still refers to the same group after its leader
// has been reaped. A recycled numeric PGID must never be a signal target.
#ifndef PIDFD_SIGNAL_PROCESS_GROUP
#define PIDFD_SIGNAL_PROCESS_GROUP (1U << 2)
#endif

enum { OUTPUT = 3, GUARD = 4, GROUP = 5 };

static void forward_signal(int sig) {
    int saved = errno;
    pidfd_send_signal(GROUP, sig, NULL, PIDFD_SIGNAL_PROCESS_GROUP);
    errno = saved;
}

// The guard lives outside both groups. Only a killed supervisor or relay
// closes its socket without first releasing the command group.
static void guard_group(int pg, int control) {
    if (setpgid(0, 0) || dup2(control, 0) < 0 || dup2(pg, 1) < 0 || close_range(2, ~0U, 0))
        _exit(125);
    if (write(0, "R", 1) != 1) _exit(125);
    char released;
    if (TEMP_FAILURE_RETRY(read(0, &released, 1)) != 1 || released != 'D')
        pidfd_send_signal(1, SIGKILL, NULL, PIDFD_SIGNAL_PROCESS_GROUP);
    _exit(0);
}

static int group_alive(void) {
    return pidfd_send_signal(GROUP, 0, NULL, PIDFD_SIGNAL_PROCESS_GROUP) == 0;
}

// A provider can kill its group *after* collecting the command status.
// Only surviving background jobs need a relay. Never retain provider fds.
static void release_group(void) {
    if (group_alive()) {
        pid_t relay = fork();
        if (relay > 0) return;
        if (!relay) {
            close(2);
            while (group_alive()) poll(NULL, 0, 1000);
            send(GUARD, "D", 1, MSG_NOSIGNAL);
            _exit(0);
        }
        dprintf(2, "T3: Could not relay later signals to surviving background processes.\n");
    }
    send(GUARD, "D", 1, MSG_NOSIGNAL);
}

static void foreground(pid_t from, pid_t to) {
    int tty = open("/dev/tty", O_RDWR | O_NOCTTY | O_CLOEXEC);
    if (tty < 0) return;
    if (tcgetpgrp(tty) == from) tcsetpgrp(tty, to);
    close(tty);
}

static long milliseconds(void) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return now.tv_sec * 1000 + now.tv_nsec / 1000000;
}

// The command is still gated. A startup failure cannot leave side effects.
static int taps_ready(int fd, int pending) {
    long deadline = milliseconds() + 15000;
    struct pollfd control = { .fd = fd, .events = POLLIN };
    while (pending) {
        long left = deadline - milliseconds();
        char stream;
        if (left <= 0 || poll(&control, 1, left) <= 0 || recv(fd, &stream, 1, MSG_DONTWAIT) != 1)
            return 0;
        if (stream == '1') pending &= ~1;
        if (stream == '2') pending &= ~2;
    }
    return 1;
}

// A tap acknowledges only after closing the delivered stream. Wait briefly
// for log flush too, but a stuck logger cannot invalidate a delivery receipt.
static int delivered(int pending, int status) {
    long limit = milliseconds() + 10000;
    long deadline = milliseconds() + 4000;
    int open_writer = 0;
    struct pollfd control = { .fd = OUTPUT, .events = POLLIN };
    shutdown(OUTPUT, SHUT_WR);
    while (1) {
        long left = deadline - milliseconds();
        if (left <= 0) break;
        int ready = poll(&control, 1, left);
        if (ready < 0 && errno == EINTR) continue;
        char ack;
        if (ready <= 0 || recv(OUTPUT, &ack, 1, MSG_DONTWAIT) != 1) break;
        long renewed = milliseconds() + 4000;
        deadline = renewed < limit ? renewed : limit;
        if (ack == 'o' || ack == 'e') open_writer = 1;
        if (ack == 'O' || ack == 'o') pending &= ~1;
        if (ack == 'E' || ack == 'e') pending &= ~2;
    }
    struct pollfd err = { .fd = 2, .events = POLLOUT };
    if ((pending || open_writer) && poll(&err, 1, 0) > 0 && (err.revents & POLLOUT)) {
        dprintf(2, "\nT3: Command %s %d. %s Check side effects before retrying.\n",
                WIFSIGNALED(status) ? "received signal" : "exited",
                WIFSIGNALED(status) ? WTERMSIG(status) : WEXITSTATUS(status),
                pending ? "Output delivery incomplete." : "Output still open. Check Jobs for later output.");
    }
    return !pending;
}

static int supervise(void *args) {
    (void)args;
    int pipes[2][2] = {{-1, -1}, {-1, -1}}, done[2];
    int capture[2];
    for (int i = 0; i < 2; i++)
        capture[i] = fcntl(i + 1, F_GETFD) >= 0 && !isatty(i + 1);
    if (!capture[0] && !capture[1]) return 0;
    // Keep write order for 2>&1. Two independent opens of one inode stay separate.
    int merged = capture[0] && capture[1] && fcntl(1, F_DUPFD_QUERY, 2) == 1;
    if (merged) capture[1] = 0;

    sigset_t signals, previous;
    int forwarded[] = {SIGHUP, SIGINT, SIGQUIT, SIGTERM, SIGUSR1, SIGUSR2, SIGPIPE};
    sigemptyset(&signals);
    for (unsigned i = 0; i < sizeof(forwarded) / sizeof(*forwarded); i++)
        sigaddset(&signals, forwarded[i]);

    if (socketpair(AF_UNIX, SOCK_STREAM, 0, done)) return 1;
    for (int i = 0; i < 2; i++)
        if (capture[i] && pipe(pipes[i])) return 1;
    // A caller can start with stdin closed. Keep control out of dup2's targets.
    if (done[0] < 3) {
        int fd = fcntl(done[0], F_DUPFD, 3);
        if (fd < 0) return 1;
        close(done[0]);
        done[0] = fd;
    }

    int group[2];
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, group)) return 1;
    sigprocmask(SIG_BLOCK, &signals, &previous);
    pid_t owner = getpid();
    pid_t command = fork();
    if (command < 0) return 1;
    if (!command) {
        prctl(PR_SET_PDEATHSIG, SIGKILL);
        if (getppid() != owner) _exit(125);
        close(group[1]);
        close(done[0]);
        close(done[1]);
        char ready;
        if (TEMP_FAILURE_RETRY(read(group[0], &ready, 1)) != 1 || ready != 'R') _exit(125);
        close(group[0]);
        for (int i = 0; i < 2; i++) {
            if (pipes[i][0] < 0) continue;
            if (dup2(pipes[i][1], i + 1) < 0) _exit(125);
            close(pipes[i][0]);
            close(pipes[i][1]);
        }
        if (merged && dup2(1, 2) < 0) _exit(125);
        // The last child launched by the startup hook belongs to the old shell.
        last_made_pid = -1;
        shell_pgrp = dollar_dollar_pid = getpid();
        set_ppid();
        sigprocmask(SIG_SETMASK, &previous, NULL);
        return 0;
    }

    prctl(PR_SET_NAME, "t3-log");
    signal(SIGCHLD, SIG_DFL);
    sigaddset(&signals, SIGTTOU);
    sigprocmask(SIG_BLOCK, &signals, NULL);
    if (setpgid(command, command)) _exit(125);
    int pg = pidfd_open(command, 0);
    if (pg < 0 || pidfd_send_signal(pg, 0, NULL, PIDFD_SIGNAL_PROCESS_GROUP)) {
        dprintf(2, "T3: Group pidfd support unavailable. Command was not run.\n");
        _exit(125);
    }
    for (int i = 0; i < 2; i++) {
        if (pipes[i][0] < 0) continue;
        pid_t tap = fork();
        if (tap < 0) _exit(125);
        if (!tap) {
            // A stopped tap must release provider fds even on supervisor timeout.
            if (prctl(PR_SET_PDEATHSIG, SIGKILL) || getppid() != owner) _exit(125);
            char leader[32];
            snprintf(leader, sizeof leader, "%d", command);
            if (dup2(pipes[i][0], 0) < 0 || dup2(i + 1, 1) < 0 || dup2(done[0], 3) < 0)
                _exit(125);
            close(2);
            if (close_range(4, ~0U, 0)) _exit(125);
            execl("/usr/bin/python3", "python3", "-I", "/opt/t3/jobs/capture.py",
                  i ? "stderr" : "stdout", leader, NULL);
            _exit(125);
        }
    }

    close(done[0]);
    int streams = capture[0] | (capture[1] << 1);
    // Cancellation while the interpreters are starting must not run the command.
    sigdelset(&signals, SIGTTOU);
    for (unsigned i = 0; i < sizeof(forwarded) / sizeof(*forwarded); i++)
        signal(forwarded[i], SIG_DFL);
    sigprocmask(SIG_UNBLOCK, &signals, NULL);
    if (!taps_ready(done[1], streams)) {
        dprintf(2, "T3: Output capture failed to start. Command was not run.\n");
        _exit(125);
    }
    sigprocmask(SIG_BLOCK, &signals, NULL);
    foreground(getpgrp(), command);
    pid_t guard = fork();
    if (guard < 0) _exit(125);
    if (!guard) guard_group(pg, group[1]);
    close(group[1]);
    if (dup2(done[1], OUTPUT) < 0 || dup2(group[0], GUARD) < 0 || dup2(pg, GROUP) < 0) _exit(125);
    if (close_range(GROUP + 1, ~0U, 0)) _exit(125);
    close(0);
    close(1);
    if (group[0] == 2 || done[1] == 2) close(2);

    // Keep forwarding during drain as well as during the command itself.
    struct sigaction action = { .sa_handler = forward_signal, .sa_flags = SA_RESTART };
    sigemptyset(&action.sa_mask);
    for (unsigned i = 0; i < sizeof(forwarded) / sizeof(*forwarded); i++)
        sigaction(forwarded[i], &action, NULL);
    sigprocmask(SIG_UNBLOCK, &signals, NULL);
    int status;
    pid_t exited;
    do {
        exited = TEMP_FAILURE_RETRY(waitpid(-1, &status, 0));
        if (exited < 0) _exit(125);
    } while (exited != command);
    foreground(command, getpgrp());
    signal(SIGCHLD, SIG_IGN);
    int complete = delivered(streams, status);
    close(OUTPUT);
    release_group();
    close(GUARD);
    if (WIFSIGNALED(status)) {
        int sig = WTERMSIG(status);
        signal(sig, SIG_DFL);
        kill(getpid(), sig);
        _exit(128 + sig);
    }
    int code = WEXITSTATUS(status);
    _exit(!complete && !code ? 125 : code);
}

struct {
    char *name;
    int (*function)(void *);
    int flags;
    char **doc;
    char *usage, *handle;
} t3_supervise_struct = {"t3_supervise", supervise, 1, NULL, "t3_supervise", NULL};
