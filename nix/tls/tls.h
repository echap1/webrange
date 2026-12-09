// TLS client sessions for a box's web browser windows (nix/tls/tls.c).
#pragma once
#include <stddef.h>

// Connect to HOST:PORT from this box (the box's resolver and routes);
// returns a socket, or -1 with err filled.
int tls_dial(const char *host, const char *port, char *err, size_t errlen);

// Run a TLS client session on the connected socket `net`: the handshake
// (SNI `servername`, any certificate: a range's are self-signed, so it
// is recorded, not checked), then relay plaintext between `in`/`out` and
// the session until both sides are done. `ready` is called once the
// handshake is done with a one-line description (version, cipher,
// certificate subject and whether it verified), or with NULL and the
// error in `err` if it failed. Returns 0, or -1 if the handshake failed.
int tls_session(int net, int in, int out, const char *servername,
                void (*ready)(void *ctx, const char *info, const char *err), void *ctx);
