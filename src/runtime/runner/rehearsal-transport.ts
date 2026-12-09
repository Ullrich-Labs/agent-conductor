const PORT = 36666;
export const REHEARSAL_ROUTE = "/v1/responses";
export const REHEARSAL_PEER_HEADER = "x-rehearsal-native-pid";
export const REHEARSAL_PROMPT = "Reply with exactly READY.";

export const REHEARSAL_PROVIDER = "offline_rehearsal";
export const REHEARSAL_CONFIG = [
  `model_provider = "${REHEARSAL_PROVIDER}"`,
  `[model_providers.${REHEARSAL_PROVIDER}]`,
  'name = "Offline rehearsal"',
  'base_url = "http:' + '//127.0.0.1:' + PORT + '/v1"',
  'wire_api = "responses"',
  "requires_openai_auth = false",
  "supports_websockets = false",
  "request_max_retries = 0",
  "stream_max_retries = 0",
];

// Run inside Bubblewrap. The only listener is on its private loopback. Accept a connection
// only if the TCP socket inode belongs to the exact exec'd provider child.
const providerBridge = (idleSeconds: number) => String.raw`
import os
import select
import socket
import subprocess
import sys
import threading

if [name for _, name in socket.if_nameindex()] != ["lo"]:
    sys.exit(1)
if len(open("/proc/net/route").read().splitlines()) != 1:
    sys.exit(1)
for path in ("/home", "/etc/resolv.conf", "/cli-home/auth.json"):
    if os.path.exists(path):
        sys.exit(1)
try:
    socket.getaddrinfo("offline-rehearsal.invalid", None)
except socket.gaierror:
    pass
else:
    sys.exit(1)

listener = socket.socket()
listener.bind(("127.0.0.1", ${PORT}))
listener.listen(1)
# Establish the only Unix connection before the native process exists. The
# supervisor closes its listener before acknowledging us. The child gets no fd.
fake = socket.socket(socket.AF_UNIX)
fake.settimeout(10)
fake.connect("/offline-provider.sock")
if fake.recv(1) != b"R":
    sys.exit(1)
fake.settimeout(None)
native = subprocess.Popen(sys.argv[1:])

def belongs_to_native(peer):
    proc = "/proc/%d" % native.pid
    executable = os.path.samefile(proc + "/exe", "/runtime/provider")
    if not executable:
        # The recorded protocol fixture uses the sandbox's pinned Node interpreter.
        with open(proc + "/cmdline", "rb") as command:
            if command.read().split(b"\0")[:2] != [b"/runtime/node", b"/runtime/provider"]:
                return False
        if not os.path.samefile(proc + "/exe", "/runtime/node"):
            return False
    local = "0100007F:%04X" % peer
    remote = "0100007F:%04X" % ${PORT}
    with open("/proc/net/tcp") as table:
        inodes = {row[9] for row in map(str.split, list(table)[1:])
                  if row[1:4] == [local, remote, "01"]}
    fds = proc + "/fd"
    for fd in os.listdir(fds):
        try:
            target = os.readlink(fds + "/" + fd)
        except FileNotFoundError:
            continue
        if target.startswith("socket:[") and target[8:-1] in inodes:
            return "native" if executable else "fixture"

def upstream():
    with fake, listener.accept()[0] as client:
        sender = belongs_to_native(client.getpeername()[1])
        if not sender:
            return
        client.settimeout(3)
        first = b""
        while b"\r\n" not in first and len(first) <= 4096:
            chunk = client.recv(4096)
            if not chunk:
                return
            first += chunk
        line, sep, rest = first.partition(b"\r\n")
        if not sep:
            return
        client.settimeout(None)
        proof = b"${REHEARSAL_PEER_HEADER}: %d %s\r\n" % (native.pid, sender.encode("ascii"))
        fake.sendall(line + sep + proof + rest)
        for sock in (fake, client):
            sock.settimeout(${idleSeconds})
        while True:
            for source in select.select([client, fake], [], [client, fake], ${idleSeconds})[0]:
                data = source.recv(8192)
                if not data:
                    return
                (fake if source is client else client).sendall(data)

threading.Thread(target=upstream, daemon=True).start()
sys.exit(native.wait())
`;

export const REHEARSAL_BRIDGE = providerBridge(10);
export const LIVE_CODEX_BRIDGE = providerBridge(50);
