// A loadable builtin lets an already initialized Bash continue after BASH_ENV,
// including login profile state, option flags, positional parameters and stdin.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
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
extern pid_t dollar_dollar_pid;
extern void set_ppid(void);

static int wait_for_command(pid_t pid, const sigset_t *signals) {
    int status;
    for (;;) {
        pid_t result = waitpid(-1, &status, WNOHANG);
        if (result == pid) return status;
        if (result > 0) continue;  // A redirected stream may finish before the command.
        if (result < 0) {
            if (errno == EINTR) continue;
            _exit(125);
        }
        int sig = sigwaitinfo(signals, NULL);
        if (sig > 0 && sig != SIGCHLD) kill(pid, sig);
    }
}

static long milliseconds(void) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return now.tv_sec * 1000 + now.tv_nsec / 1000000;
}

// A tap acknowledges only after closing the delivered stream. Wait briefly
// for log flush too, but a stuck logger cannot invalidate a delivery receipt.
static int delivered(int pending) {
    long deadline = milliseconds() + 1500;
    struct pollfd control = { .fd = 3, .events = POLLIN };
    shutdown(3, SHUT_WR);
    while (1) {
        long left = deadline - milliseconds();
        if (left <= 0) break;
        int ready = poll(&control, 1, left);
        if (ready < 0 && errno == EINTR) continue;
        char ack;
        if (ready <= 0 || recv(3, &ack, 1, MSG_DONTWAIT) != 1) break;
        if (ack == 'O') pending &= ~1;
        if (ack == 'E') pending &= ~2;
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
    int forwarded[] = {SIGHUP, SIGINT, SIGQUIT, SIGTERM, SIGUSR1, SIGUSR2, SIGPIPE, SIGCHLD};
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

    sigprocmask(SIG_BLOCK, &signals, &previous);
    pid_t owner = getpid();
    pid_t command = fork();
    if (command < 0) return 1;
    if (!command) {
        prctl(PR_SET_PDEATHSIG, SIGKILL);
        if (getppid() != owner) _exit(125);
        close(done[0]);
        close(done[1]);
        for (int i = 0; i < 2; i++) {
            if (pipes[i][0] < 0) continue;
            if (dup2(pipes[i][1], i + 1) < 0) _exit(125);
            close(pipes[i][0]);
            close(pipes[i][1]);
        }
        if (merged && dup2(1, 2) < 0) _exit(125);
        dollar_dollar_pid = getpid();
        set_ppid();
        sigprocmask(SIG_SETMASK, &previous, NULL);
        return 0;
    }

    prctl(PR_SET_NAME, "t3-log");
    signal(SIGCHLD, SIG_DFL);
    for (int i = 0; i < 2; i++) {
        if (pipes[i][0] < 0) continue;
        pid_t tap = fork();
        if (tap < 0) {
            kill(command, SIGKILL);
            _exit(125);
        }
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

    if (dup2(done[1], 3) < 0) _exit(125);
    if (close_range(4, ~0U, 0)) _exit(125);
    close(0);
    close(1);
    close(2);
    int status = wait_for_command(command, &signals);
    signal(SIGCHLD, SIG_IGN);
    int complete = delivered(capture[0] | (capture[1] << 1));
    close(3);
    if (WIFSIGNALED(status)) {
        int sig = WTERMSIG(status);
        signal(sig, SIG_DFL);
        kill(getpid(), sig);
        sigprocmask(SIG_UNBLOCK, &signals, NULL);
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
