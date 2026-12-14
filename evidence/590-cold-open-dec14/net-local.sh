#!/bin/bash
set -euo pipefail
python3 - <<'PYLO'
import fcntl, socket, struct
with socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as s:
    addr=struct.pack('16sH', b'lo', 0)
    flags=struct.unpack('16sH',fcntl.ioctl(s,0x8913,addr))[-1]
    fcntl.ioctl(s,0x8914,struct.pack('16sH',b'lo',flags|1))
PYLO
exec "$@"
