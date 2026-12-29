import mmap
import socket
import struct
import threading
import time

HOST, PORT = "0.0.0.0", 8097
SHM_PATH = "/dev/shm/synaps_neuro_pcm_v2"
CHUNK = 2048
STREAM_GAIN = 1.0

HDR_U = struct.Struct("<QQIIII")

SEQ_U = struct.Struct("<Q")

def read_v2_seqlock(mv, retries=8):
    for _ in range(retries):
        s0, w0, sr0, ch0, cap0, _ = HDR_U.unpack_from(mv, 0)
        if (s0 & 1) != 0:
            continue
        s1 = SEQ_U.unpack_from(mv, 0)[0]
        if s0 == s1 and (s1 & 1) == 0:
            return s1, w0, sr0, ch0, cap0, True
    s1, w1, sr1, ch1, cap1, _ = HDR_U.unpack_from(mv, 0)
    return s1, w1, sr1, ch1, cap1, False

Q_U = struct.Struct("<Q")
FF_U = struct.Struct("<ff")
HH_P = struct.Struct("<hh")

with open(SHM_PATH, "rb") as _f:
    MM = mmap.mmap(_f.fileno(), 0, access=mmap.ACCESS_READ)
MV = memoryview(MM)
MM_SIZE = len(MM)


def handle_client(conn: socket.socket, addr) -> None:
    try:
        try:
            conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass
        try:
            conn.settimeout(1.0)
            _ = conn.recv(4096)
        except (socket.timeout, OSError):
            pass
        conn.settimeout(2.0)

        conn.sendall(
            b"HTTP/1.1 200 OK\r\n"
            b"Content-Type: application/octet-stream\r\n"
            b"Cache-Control: no-store\r\n"
            b"Connection: close\r\n\r\n"
        )

        seq, w, sr, ch, cap, _ = HDR_U.unpack_from(MV, 0)
        sr = sr or 48000
        ch = ch or 2
        frame_bytes = ch * 4
        data_offset = 40
        max_frames = max(1, (MM_SIZE - data_offset) // frame_bytes)
        ring_cap = min(cap or max_frames, max_frames)

        target_lag = CHUNK * 6
        init_c = max(0, w - target_lag)
        cursor = init_c - (init_c % 256)
        next_t = time.monotonic()
        prev_l = prev_r = 0.0
        out = bytearray(CHUNK * 4)
        out_mv = memoryview(out)

        loops = 0
        resyncs = 0
        underruns = 0
        partial = 0
        need_ramp = False
        last_log = time.monotonic()

        while True:
            loops += 1
            _, w, _, _, _, _ = read_v2_seqlock(MV)
            if w < cursor or (w - cursor) > ring_cap:
                resyncs += 1
                aligned = max(0, w - target_lag)
                cursor = aligned - (aligned % 256)
                need_ramp = True

            avail = w - cursor
            if avail <= 0:
                underruns += 1
                for i in range(CHUNK):
                    fade = 0.985 ** i
                    li = max(-32768, min(32767, int(prev_l * STREAM_GAIN * fade * 32767.0)))
                    ri = max(-32768, min(32767, int(prev_r * STREAM_GAIN * fade * 32767.0)))
                    HH_P.pack_into(out_mv, i * 4, li, ri)
                prev_l *= 0.985 ** CHUNK
                prev_r *= 0.985 ** CHUNK
                if abs(prev_l) < 1e-4:
                    prev_l = prev_r = 0.0
                need_ramp = True
            else:
                n = min(CHUNK, avail)
                if n < CHUNK:
                    partial += 1
                ramp_len = min(64, n) if need_ramp else 0
                for i in range(n):
                    off = data_offset + ((cursor + i) % ring_cap) * frame_bytes
                    if off + 8 > MM_SIZE:
                        l = r = 0.0
                    else:
                        l, r = FF_U.unpack_from(MV, off)
                    if l != l or r != r:
                        l = r = 0.0
                    if ramp_len > 0 and i < ramp_len:
                        t = (i + 1) / float(ramp_len)
                        l = prev_l * (1.0 - t) + l * t
                        r = prev_r * (1.0 - t) + r * t
                    li = max(-32768, min(32767, int(l * STREAM_GAIN * 32767.0)))
                    ri = max(-32768, min(32767, int(r * STREAM_GAIN * 32767.0)))
                    HH_P.pack_into(out_mv, i * 4, li, ri)
                    prev_l, prev_r = l, r
                need_ramp = False
                if n < CHUNK:
                    for i in range(n, CHUNK):
                        fade = 0.96 ** (i - n + 1)
                        li = max(-32768, min(32767, int(prev_l * STREAM_GAIN * fade * 32767.0)))
                        ri = max(-32768, min(32767, int(prev_r * STREAM_GAIN * fade * 32767.0)))
                        HH_P.pack_into(out_mv, i * 4, li, ri)
                    prev_l = prev_r = 0.0
                    need_ramp = True
                cursor += n

            conn.sendall(out_mv)

            now = time.monotonic()
            if now - last_log >= 2.0:
                print(
                    f"[stream] addr={addr} loops={loops} resyncs={resyncs} "
                    f"underruns={underruns} partial={partial} avail={avail} w={w} c={cursor}",
                    flush=True,
                )
                loops = resyncs = underruns = partial = 0
                last_log = now

            next_t += CHUNK / float(sr)
            dt = next_t - time.monotonic()
            if dt > 0:
                time.sleep(dt)
            else:
                next_t = time.monotonic()
    except (BrokenPipeError, ConnectionResetError, TimeoutError, socket.timeout, OSError):
        pass
    except Exception:
        print(f"[stream] client {addr} error:", flush=True)
    finally:
        try:
            conn.close()
        except OSError:
            pass


def main() -> None:
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((HOST, PORT))
    srv.listen(32)
    print(f"[stream] listening on {HOST}:{PORT} shm={SHM_PATH} size={MM_SIZE}", flush=True)
    while True:
        conn, addr = srv.accept()
        threading.Thread(target=handle_client, args=(conn, addr), daemon=True).start()


if __name__ == "__main__":
    main()
