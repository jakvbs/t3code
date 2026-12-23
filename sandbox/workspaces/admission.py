"""Admit new sessions in FIFO order under memory pressure. Kernel limits still cover every job."""
import asyncio
from pathlib import Path
import time

# Headroom for starting a provider. Heavy commands remain in the agents slice
# even when called through an arbitrary script. Reclaimable cache isn't a reservation.
MIN_HEADROOM = 256 * 1024**2


def has_room(slice_path, meminfo=Path("/proc/meminfo")):
    available = next(int(line.split()[1]) * 1024 for line in meminfo.read_text().splitlines()
                     if line.startswith("MemAvailable:"))
    if available < MIN_HEADROOM:
        return False
    try:
        upper = (slice_path / "memory.high").read_text().strip()
        if upper == "max":
            upper = (slice_path / "memory.max").read_text().strip()
        if upper == "max":
            return True
        used = int((slice_path / "memory.current").read_text())
        stats = dict(line.split() for line in (slice_path / "memory.stat").read_text().splitlines())
        return used - int(stats["inactive_file"]) + MIN_HEADROOM < int(upper)
    except FileNotFoundError:
        # The first scope creates the slice.
        return True


class Admission:
    def __init__(self, room):
        self.room = room
        self.fifo = asyncio.Lock()
        self.pending = {}
        self.last = 0

    async def admit(self, owner, reader):
        start = time.monotonic()
        ticket = object()
        self.pending[ticket] = owner
        try:
            async with asyncio.timeout(90):
                async with self.fifo:
                    while True:
                        if reader.at_eof():
                            raise ConnectionError("Cancelled while waiting for memory")
                        if self.room() and time.monotonic() - self.last >= 0.075:
                            self.last = time.monotonic()
                            return round((self.last - start) * 1000)
                        await asyncio.sleep(0.1)
        except TimeoutError:
            raise ValueError("Sandbox memory pressure. Stop an idle stack and retry.") from None
        finally:
            del self.pending[ticket]
